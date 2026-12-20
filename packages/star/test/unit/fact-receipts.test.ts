import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubIngestBatchRequestSchema,
  type ArchiveFact,
  type HubIngestBatchAck,
  type TicketGraphObservationFactPayload,
} from "@star/protocol";

import { inspectHubWorkReadOnly } from "../../src/shared/state-generation.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { OutboxSyncer } from "../../src/sync/outbox-syncer.ts";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function createTempStorage(nodeId = "node-fact-receipts"): {
  readonly dir: string;
  readonly storage: StarStorage;
} {
  const dir = mkdtempSync(path.join(tmpdir(), "star-fact-receipts-"));
  const storage = new StarStorage({
    dbPath: path.join(dir, "star.db"),
    stateDir: dir,
    nodeId,
  });
  return { dir, storage };
}

void describe("Node outbox independent factId and strict receipt verification", () => {
  void it("assigns distinct stable factIds per turn observation, keeps them unchanged across whole and split batches, and only clears verified receipts", async () => {
    const { dir, storage } = createTempStorage();
    const hubUrl = "http://127.0.0.1:4399";
    try {
      const accepted = storage.acceptInvoke({
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        requestHash: sha256Hex("req-1"),
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
        prompt: "verify fact receipts",
      });
      assert.equal(accepted.kind, "accepted");
      const turnId = accepted.turn.turnId;

      storage.settleTurn({
        turnId,
        status: "completed",
        resultText: "done",
      });

      const wholeBatch = storage.readPendingOutboxBatch({
        targetHubUrl: hubUrl,
        maxItems: 200,
      });
      assert.ok(wholeBatch !== undefined);

      const turnFactsWhole = wholeBatch.request.facts.filter(
        (
          fact,
        ): fact is Extract<ArchiveFact, { factType: "turn_observation" }> =>
          fact.factType === "turn_observation" &&
          fact.subject.turnId === turnId,
      );
      assert.equal(turnFactsWhole.length, 2);
      assert.notEqual(turnFactsWhole[0]!.factId, turnFactsWhole[1]!.factId);
      assert.match(turnFactsWhole[0]!.factId, /^fct_[0-9a-f]{24}$/u);
      assert.match(turnFactsWhole[1]!.factId, /^fct_[0-9a-f]{24}$/u);
      assert.deepStrictEqual(
        turnFactsWhole.map((f) => f.payload.status),
        ["running", "completed"],
      );

      // Reading again with maxItems=1 (split retry) must preserve exact factId, observedAt, and contentSha256.
      const splitFirst = storage.readPendingOutboxBatch({
        targetHubUrl: hubUrl,
        maxItems: 1,
      });
      assert.ok(splitFirst !== undefined);
      assert.equal(splitFirst.sentRows.length, 1);
      const firstRow = splitFirst.sentRows[0]!;
      const matchingWholeRow = wholeBatch.sentRows.find(
        (r) => r.outboxSeq === firstRow.outboxSeq,
      );
      assert.deepStrictEqual(firstRow, matchingWholeRow);
      if (splitFirst.request.facts.length > 0) {
        const splitFact = splitFirst.request.facts[0]!;
        const wholeFact = wholeBatch.request.facts.find(
          (f) => f.factId === splitFact.factId,
        );
        assert.deepStrictEqual(splitFact, wholeFact);
      } else {
        assert.equal(splitFirst.request.blobs.length, 1);
        const splitBlob = splitFirst.request.blobs[0]!;
        assert.ok(
          wholeBatch.request.blobs.some(
            (b) => b.blobHash === splitBlob.blobHash,
          ),
        );
      }

      const [runningFact, completedFact] = turnFactsWhole;
      assert.ok(runningFact !== undefined && completedFact !== undefined);

      // Forged receipt: wrong digest for runningFact, wrong factType for completedFact,
      // and object-latest-state confirmation using turnId instead of factId -> nothing cleared!
      const forgedAck: HubIngestBatchAck = {
        ackedBlobs: [],
        acked: [
          {
            factId: runningFact.factId,
            factType: "turn_observation",
            contentSha256: sha256Hex("mismatch"),
            disposition: "stored",
          },
          {
            factId: completedFact.factId,
            factType: "session_state",
            contentSha256: completedFact.contentSha256,
            disposition: "stored",
          },
          {
            factId: turnId,
            factType: "turn_observation",
            contentSha256: completedFact.contentSha256,
            disposition: "stored",
          },
        ],
        unconfirmed: [],
        conflicts: [],
      };
      const forgedApplied = storage.applyHubBatchAck({
        targetHubUrl: hubUrl,
        sentRows: wholeBatch.sentRows,
        ack: forgedAck,
        syncedAt: "2026-12-20T01:05:00.000Z",
      });
      assert.equal(forgedApplied.deletedCount, 0);

      const stillPending = storage.readPendingOutboxBatch({
        targetHubUrl: hubUrl,
        maxItems: 200,
      });
      assert.ok(stillPending !== undefined);
      assert.equal(stillPending.sentRows.length, wholeBatch.sentRows.length);

      // Partial 409 ack: runningFact and valid siblings confirmed, completedFact conflicted.
      let pass = 0;
      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
          effectiveSource: "node_config",
        }),
        resolveHubAuth: () => ({ token: "ingest-only", source: "ephemeral" }),
        fetchImpl: async (_url, init) => {
          pass += 1;
          const body = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
          );
          const ack: HubIngestBatchAck =
            pass === 1
              ? {
                  ackedBlobs: body.blobs.map((b) => ({
                    blobHash: b.blobHash,
                    disposition: "stored",
                  })),
                  acked: body.facts
                    .filter((f) => f.factId === runningFact.factId)
                    .map((f) => ({
                      factId: f.factId,
                      factType: f.factType,
                      contentSha256: f.contentSha256,
                      disposition: "stored",
                    })),
                  unconfirmed: [],
                  conflicts: body.facts
                    .filter((f) => f.factId === completedFact.factId)
                    .map((f) => ({
                      factId: f.factId,
                      factType: f.factType,
                      reason: "FACT_ID_CONTENT_CONFLICT",
                      existingFactId: f.factId,
                      existingContentSha256: sha256Hex("orig"),
                      incomingContentSha256: f.contentSha256,
                      message: "conflict on completed fact",
                    })),
                }
              : {
                  ackedBlobs: [],
                  acked: body.facts.map((f) => ({
                    factId: f.factId,
                    factType: f.factType,
                    contentSha256: f.contentSha256,
                    disposition: "duplicate_same_content",
                  })),
                  unconfirmed: [],
                  conflicts: [],
                };
          return new Response(JSON.stringify(ack), {
            status: pass === 1 ? 409 : 200,
            headers: {
              "content-type": "application/json",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            },
          });
        },
      });

      await syncer.flushOnce();

      const remainingAfter409 = storage.readPendingOutboxBatch({
        targetHubUrl: hubUrl,
      });
      assert.equal(remainingAfter409, undefined);
      const syncCtx = storage.getHubSyncContext(hubUrl);
      assert.equal(syncCtx?.status.pendingCount, 1);
      assert.match(
        syncCtx?.conflictError ?? "",
        new RegExp(completedFact.factId, "u"),
      );
      assert.doesNotMatch(
        syncCtx?.conflictError ?? "",
        new RegExp(runningFact.factId, "u"),
      );
      await syncer.stop();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("does not spin infinitely when a receipt acks a blob while marking its dependent fact unconfirmed for MISSING_BLOB", async () => {
    const { dir, storage } = createTempStorage("node-unconfirmed-churn");
    const hubUrl = "http://127.0.0.1:4398";
    try {
      const accepted = storage.acceptInvoke({
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        requestHash: sha256Hex("req-churn"),
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
        prompt: "prompt text",
      });
      assert.equal(accepted.kind, "accepted");
      const entry = storage.appendTranscriptEntry({
        sessionId: accepted.session.sessionId,
        turnId: accepted.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "blob dependent body",
        completeness: "complete",
      });

      let requests = 0;
      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        resolveHubAuth: () => ({ token: "ingest-only", source: "ephemeral" }),
        fetchImpl: async (_url, init) => {
          requests += 1;
          const body = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
          );
          const ack: HubIngestBatchAck = {
            ackedBlobs: body.blobs.map((b) => ({
              blobHash: b.blobHash,
              disposition: "stored",
            })),
            acked: body.facts
              .filter(
                (f) =>
                  !(
                    f.factType === "transcript_entry" &&
                    f.payload.entryId === entry.entryId
                  ),
              )
              .map((f) => ({
                factId: f.factId,
                factType: f.factType,
                contentSha256: f.contentSha256,
                disposition: "stored",
              })),
            unconfirmed: body.facts
              .filter(
                (f) =>
                  f.factType === "transcript_entry" &&
                  f.payload.entryId === entry.entryId,
              )
              .map((f) => ({
                factId: f.factId,
                factType: f.factType,
                reason: "MISSING_BLOB",
                missingId:
                  f.factType === "transcript_entry"
                    ? (f.payload.contentBlobHash ?? entry.entryId)
                    : f.factId,
              })),
            conflicts: [],
          };
          return new Response(JSON.stringify(ack), {
            status: 200,
            headers: {
              "content-type": "application/json",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            },
          });
        },
      });

      await syncer.flushOnce();
      // Pass 1 confirms non-entry facts and leaves entry + its required blob;
      // Pass 2 sees zero net progress and backs off immediately instead of looping.
      assert.equal(requests, 2);
      assert.equal(storage.isTranscriptEntryHubConfirmed(entry.entryId), false);
      const remaining = storage.readPendingOutboxBatch({
        targetHubUrl: hubUrl,
      });
      assert.ok(remaining !== undefined);
      assert.equal(remaining.request.blobs.length, 1);
      assert.equal(remaining.request.facts.length, 1);
      assert.equal(remaining.request.facts[0]?.factType, "transcript_entry");
      await syncer.stop();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("enqueues ticket_graph_observation with contentBlobHash dependencies, protects MISSING_BLOB requeue, and counts in hub work summaries", () => {
    const { dir, storage } = createTempStorage("node-ticket-outbox");
    const hubUrl = "http://127.0.0.1:4397";
    try {
      const markdown =
        '---\nid: "07"\nstatus: "open"\nblocked_by: ["08"]\n---\n\n# Ticket 07\n';
      const contentBytes = Buffer.from(markdown, "utf8");
      const contentBlobHash = sha256Hex(markdown);
      const factId = "obs_000000000000000000000007";
      const observedAt = "2026-12-20T02:00:00.000Z";
      const ticketGraphId = "tg_0123456789abcdef01234567";
      const payload: TicketGraphObservationFactPayload = {
        observationId: factId,
        operation: "create",
        replica: { copyRoot: "/repo-a", configPath: "star-tickets.json" },
        graphConfig: {
          ticketGraphId,
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        },
        completeness: "partial_write",
        items: [
          {
            changeId: "tch_000000000000000000000007",
            seq: 1,
            ticketId: "07",
            filePath: "issues/07.md",
            fileState: "written",
            historyState: "recorded",
            statusAfter: "open",
            blockedByAfter: ["08"],
            contentBlobHash,
          },
        ],
      };

      const enqueued = storage.enqueueTicketGraphObservation({
        targetHubUrl: hubUrl,
        factId,
        observedAt,
        ticketGraphId,
        payload,
        blobs: [{ blobHash: contentBlobHash, contentBytes }],
      });
      assert.equal(enqueued.factId, factId);

      // Re-enqueueing the exact same factId is idempotent.
      storage.enqueueTicketGraphObservation({
        targetHubUrl: hubUrl,
        factId,
        observedAt,
        ticketGraphId,
        payload,
        blobs: [{ blobHash: contentBlobHash, contentBytes }],
      });

      const workSummaries = storage.getHubWorkSummaries();
      assert.equal(workSummaries.length, 1);
      assert.equal(workSummaries[0]?.hubUrl, hubUrl);
      assert.equal(workSummaries[0]?.pendingOutboxCount, 2);

      const readOnlyWork = inspectHubWorkReadOnly(dir, {
        dbPath: path.join(dir, "star.db"),
      });
      assert.deepStrictEqual(readOnlyWork, workSummaries);

      const batch = storage.readPendingOutboxBatch({
        targetHubUrl: hubUrl,
        maxItems: 10,
      });
      assert.ok(batch !== undefined);
      assert.equal(batch.request.blobs.length, 1);
      assert.equal(batch.request.blobs[0]?.blobHash, contentBlobHash);
      assert.equal(batch.request.facts.length, 1);
      assert.equal(batch.request.facts[0]?.factId, factId);
      assert.equal(batch.request.facts[0]?.observedAt, observedAt);

      // Simulate Hub returning MISSING_BLOB while acking the blob: both stay queued!
      const unconfirmedAck: HubIngestBatchAck = {
        ackedBlobs: [{ blobHash: contentBlobHash, disposition: "stored" }],
        acked: [],
        unconfirmed: [
          {
            factId,
            factType: "ticket_graph_observation",
            reason: "MISSING_BLOB",
            missingId: contentBlobHash,
          },
        ],
        conflicts: [],
      };
      const appliedUnconfirmed = storage.applyHubBatchAck({
        targetHubUrl: hubUrl,
        sentRows: batch.sentRows,
        ack: unconfirmedAck,
        syncedAt: "2026-12-20T02:00:05.000Z",
      });
      assert.equal(appliedUnconfirmed.deletedCount, 0);

      // Now confirm both blob and fact cleanly.
      const fact = batch.request.facts[0]!;
      const appliedOk = storage.applyHubBatchAck({
        targetHubUrl: hubUrl,
        sentRows: batch.sentRows,
        ack: {
          ackedBlobs: [{ blobHash: contentBlobHash, disposition: "stored" }],
          acked: [
            {
              factId: fact.factId,
              factType: fact.factType,
              contentSha256: fact.contentSha256,
              disposition: "stored",
            },
          ],
          unconfirmed: [],
          conflicts: [],
        },
        syncedAt: "2026-12-20T02:00:10.000Z",
      });
      assert.equal(appliedOk.deletedCount, 2);
      assert.deepStrictEqual(storage.getHubWorkSummaries(), []);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("emits distinct tool_call_observation factIds for started and completed while keeping terminal state on late started updates", () => {
    const { dir, storage } = createTempStorage("node-tool-history");
    const hubUrl = "http://127.0.0.1:4397";
    try {
      const accepted = storage.acceptInvoke({
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        requestHash: sha256Hex("req-tool-hist"),
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
        prompt: "inspect tool observations",
      });
      assert.equal(accepted.kind, "accepted");
      const { session, turn } = accepted;

      storage.upsertToolCall({
        sessionId: session.sessionId,
        turnId: turn.turnId,
        toolCallId: "call_1",
        toolName: "read_file",
        status: "started",
        startedAt: "2026-12-20T02:00:00.000Z",
        completeness: "unknown",
      });
      storage.upsertToolCall({
        sessionId: session.sessionId,
        turnId: turn.turnId,
        toolCallId: "call_1",
        toolName: "read_file",
        status: "completed",
        startedAt: "2026-12-20T02:00:00.000Z",
        endedAt: "2026-12-20T02:00:02.000Z",
        durationMs: 2000,
        completeness: "complete",
      });
      // Late started frame must not regress completed state.
      const afterLate = storage.upsertToolCall({
        sessionId: session.sessionId,
        turnId: turn.turnId,
        toolCallId: "call_1",
        toolName: "read_file",
        status: "started",
        startedAt: "2026-12-20T02:00:00.000Z",
        completeness: "unknown",
      });
      assert.equal(afterLate.status, "completed");
      assert.equal(afterLate.durationMs, 2000);

      const batch = storage.readPendingOutboxBatch({
        targetHubUrl: hubUrl,
        maxItems: 200,
      });
      assert.ok(batch !== undefined);
      const toolFacts = batch.request.facts.filter(
        (
          fact,
        ): fact is Extract<
          ArchiveFact,
          { factType: "tool_call_observation" }
        > => fact.factType === "tool_call_observation",
      );
      assert.equal(toolFacts.length, 2);
      assert.notEqual(toolFacts[0]!.factId, toolFacts[1]!.factId);
      assert.deepStrictEqual(
        toolFacts.map((fact) => fact.payload.status),
        ["started", "completed"],
      );
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
