import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  archiveFactSchema,
  computeArchiveFactContentSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExecutionEventsPageResponseSchema,
  hubIngestBatchAckSchema,
  hubTurnDetailResponseSchema,
  turnsPageResponseSchema,
  type ArchiveFact,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function makeTempDbPath(): { readonly dir: string; readonly dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "star-hub-turn-history-"));
  return { dir, dbPath: path.join(dir, "hub-v3.sqlite") };
}

function makeNormalizedFact(
  input:
    | Omit<Extract<ArchiveFact, { factType: "session_state" }>, "contentSha256">
    | Omit<
        Extract<ArchiveFact, { factType: "turn_observation" }>,
        "contentSha256"
      >,
): ArchiveFact {
  const placeholder =
    "0000000000000000000000000000000000000000000000000000000000000000";
  const normalized = archiveFactSchema.parse({
    ...input,
    contentSha256: placeholder,
  });
  return {
    ...normalized,
    contentSha256: computeArchiveFactContentSha256(normalized),
  };
}

void describe("Hub v2 turn_observation invariants and execution-events readback", () => {
  void it("paginates out-of-order observations with tie-break order, enforces auth and cursor binding, rejects invariant conflicts, and keeps current turn state settled", async () => {
    const { dir, dbPath } = makeTempDbPath();
    const ingestToken = "ingest-history-secret";
    const readToken = "read-history-secret";
    const storage = new HubStorage({ dbPath });
    const app = createHubApp({ storage, ingestToken, readToken });

    try {
      const t0 = "2026-12-20T02:00:00.000Z";
      const t1 = "2026-12-20T02:00:05.000Z";
      const target = { harness: "mcode", model: "acme/review" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws",
        effectiveCwd: "/tmp/ws",
        keepWorktree: false,
        worktreeRetained: false,
      };
      const promptText = "Review ticket 16 carefully.";
      const resultText = "Approved with notes.";
      const promptBlobHash = sha256Hex(promptText);
      const resultBlobHash = sha256Hex(resultText);

      const sessionFact = makeNormalizedFact({
        factId: "fct_000000000000000000001600",
        factType: "session_state",
        nodeId: "node-h1",
        observedAt: t0,
        subject: { sessionId: "ses_h1" },
        payload: {
          sessionId: "ses_h1",
          nodeId: "node-h1",
          lifecycle: "open",
          summaryStatus: "running",
          executionTarget: target,
          effortSelection: "harness_default",
          allowNestedDispatch: false,
          workspace,
          archiveMode: "hub",
          nativeContextRecoverable: false,
          turnCount: 1,
          latestTurnId: "trn_h1",
          latestTurnStatus: "running",
          createdAt: t0,
          updatedAt: t0,
        },
      });

      // Completed observation arrives first without promptText or daemonVersion.
      const completedFact = makeNormalizedFact({
        factId: "fct_000000000000000000001603",
        factType: "turn_observation",
        nodeId: "node-h1",
        observedAt: t1,
        subject: { sessionId: "ses_h1", turnId: "trn_h1" },
        payload: {
          turnId: "trn_h1",
          sessionId: "ses_h1",
          turnSeq: 1,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: target,
          effortSelection: "harness_default",
          observedTarget: {
            provider: "acme",
            model: "acme/review",
            harnessVersion: "1.4.0",
          },
          resultText,
          resultBlobHash,
          hasTranscriptGap: true,
          observationGaps: [
            {
              scope: "transcript",
              code: "delta_dropped",
              message: "One streaming chunk dropped.",
            },
          ],
          startedAt: t0,
          endedAt: t1,
        },
      });

      // Two earlier observations share identical observedAt (tie-break on factId ASC).
      const runningLateB = makeNormalizedFact({
        factId: "fct_000000000000000000001602",
        factType: "turn_observation",
        nodeId: "node-h1",
        observedAt: t0,
        subject: { sessionId: "ses_h1", turnId: "trn_h1" },
        payload: {
          turnId: "trn_h1",
          sessionId: "ses_h1",
          turnSeq: 1,
          status: "stopping",
          daemonVersion: "0.2.0",
          replyDeliveryStatus: "pending",
          requestedTarget: target,
          effortSelection: "harness_default",
          promptText,
          promptBlobHash,
          hasTranscriptGap: false,
          startedAt: t0,
        },
      });

      const runningLateA = makeNormalizedFact({
        factId: "fct_000000000000000000001601",
        factType: "turn_observation",
        nodeId: "node-h1",
        observedAt: t0,
        subject: { sessionId: "ses_h1", turnId: "trn_h1" },
        payload: {
          turnId: "trn_h1",
          sessionId: "ses_h1",
          turnSeq: 1,
          status: "running",
          daemonVersion: "0.2.0",
          replyDeliveryStatus: "pending",
          requestedTarget: target,
          effortSelection: "harness_default",
          promptText,
          promptBlobHash,
          hasTranscriptGap: false,
          startedAt: t0,
        },
      });

      const ingestRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-h1",
          sentAt: t1,
          blobs: [],
          facts: [sessionFact, completedFact, runningLateB, runningLateA],
        }),
      });
      assert.equal(ingestRes.status, 200);
      assert.equal(
        ingestRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const ack = hubIngestBatchAckSchema.parse(await ingestRes.json());
      assert.equal(ack.acked.length, 4);
      assert.deepStrictEqual(ack.conflicts, []);

      // Replaying identical observations creates no duplicate history rows.
      const replayRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-h1",
          sentAt: t1,
          blobs: [],
          facts: [runningLateA, completedFact],
        }),
      });
      assert.equal(replayRes.status, 200);
      const replayAck = hubIngestBatchAckSchema.parse(await replayRes.json());
      assert.deepStrictEqual(
        replayAck.acked.map((a) => a.disposition),
        ["duplicate_same_content", "duplicate_same_content"],
      );

      // Auth checks: missing token -> 401, ingest token -> 403.
      const unauth = await app.request(
        "/api/v2/execution-events?recordKind=turn_observation&turnId=trn_h1",
      );
      assert.equal(unauth.status, 401);
      assert.equal(
        unauth.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const forbidden = await app.request(
        "/api/v2/execution-events?recordKind=turn_observation&turnId=trn_h1",
        {
          headers: { authorization: `Bearer ${ingestToken}` },
        },
      );
      assert.equal(forbidden.status, 403);
      assert.equal(
        forbidden.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      // Missing turn in execution-events -> 200 empty list; turn detail -> 404 TURN_NOT_FOUND.
      const missingFilterRes = await app.request(
        "/api/v2/execution-events?recordKind=turn_observation&turnId=trn_missing",
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      assert.equal(missingFilterRes.status, 200);
      assert.deepStrictEqual(
        hubExecutionEventsPageResponseSchema.parse(
          await missingFilterRes.json(),
        ),
        { items: [] },
      );

      const missingRes = await app.request("/api/v2/turns/trn_missing", {
        headers: { authorization: `Bearer ${readToken}` },
      });
      assert.equal(missingRes.status, 404);
      assert.equal(
        missingRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const missingBody = (await missingRes.json()) as {
        readonly code: string;
      };
      assert.equal(missingBody.code, "TURN_NOT_FOUND");

      // Paginate through all 3 observations with limit=1.
      const page1Res = await app.request(
        "/api/v2/execution-events?recordKind=turn_observation&turnId=trn_h1&limit=1",
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      assert.equal(page1Res.status, 200);
      assert.equal(
        page1Res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const page1 = hubExecutionEventsPageResponseSchema.parse(
        await page1Res.json(),
      );
      assert.equal(page1.items.length, 1);
      assert.equal(page1.items[0]?.turnId, "trn_h1");
      assert.equal(page1.items[0]?.sessionId, "ses_h1");
      assert.equal(page1.items[0]?.factId, runningLateA.factId);
      assert.equal(page1.items[0]?.payload.status, "running");
      assert.equal(page1.items[0]?.payload.daemonVersion, "0.2.0");
      assert.equal(page1.items[0]?.payload.replyDeliveryStatus, "pending");
      assert.ok(page1.nextCursor !== undefined);

      // Cursor from trn_h1 must be rejected for another turnId and forged cursors.
      const badScopeRes = await app.request(
        `/api/v2/execution-events?recordKind=turn_observation&turnId=trn_other&cursor=${encodeURIComponent(page1.nextCursor)}`,
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      assert.equal(badScopeRes.status, 400);

      const secondTurnFact = makeNormalizedFact({
        factId: "fct_000000000000000000001610",
        factType: "turn_observation",
        nodeId: "node-h1",
        observedAt: t0,
        subject: { sessionId: "ses_h1", turnId: "trn_h2" },
        payload: {
          turnId: "trn_h2",
          sessionId: "ses_h1",
          turnSeq: 2,
          status: "completed",
          daemonVersion: "0.2.0",
          replyDeliveryStatus: "no_reply_body",
          requestedTarget: target,
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t0,
          endedAt: t1,
        },
      });
      await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-h1",
          sentAt: t1,
          blobs: [],
          facts: [secondTurnFact],
        }),
      });

      const crossTurnCursorRes = await app.request(
        `/api/v2/execution-events?recordKind=turn_observation&turnId=trn_h2&cursor=${encodeURIComponent(page1.nextCursor)}`,
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      assert.equal(crossTurnCursorRes.status, 400);
      assert.equal(
        crossTurnCursorRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      const forgedCursorRes = await app.request(
        `/api/v2/execution-events?recordKind=turn_observation&turnId=trn_h1&cursor=${encodeURIComponent(Buffer.from('{"kind":"turns","scope":"session","scopeId":"ses_h1","turnSeq":1}', "utf8").toString("base64url"))}`,
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      assert.equal(forgedCursorRes.status, 400);

      const page2Res = await app.request(
        `/api/v2/execution-events?recordKind=turn_observation&turnId=trn_h1&limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`,
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      assert.equal(page2Res.status, 200);
      const page2 = hubExecutionEventsPageResponseSchema.parse(
        await page2Res.json(),
      );
      assert.equal(page2.items.length, 1);
      assert.equal(page2.items[0]?.factId, runningLateB.factId);
      assert.equal(page2.items[0]?.payload.status, "stopping");
      assert.ok(page2.nextCursor !== undefined);

      const page3Res = await app.request(
        `/api/v2/execution-events?recordKind=turn_observation&turnId=trn_h1&limit=1&cursor=${encodeURIComponent(page2.nextCursor)}`,
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      assert.equal(page3Res.status, 200);
      const page3 = hubExecutionEventsPageResponseSchema.parse(
        await page3Res.json(),
      );
      assert.equal(page3.items.length, 1);
      assert.equal(page3.items[0]?.factId, completedFact.factId);
      assert.equal(page3.items[0]?.payload.status, "completed");
      assert.equal(page3.items[0]?.payload.daemonVersion, undefined);
      assert.equal(page3.items[0]?.payload.replyDeliveryStatus, "delivered");
      assert.equal(page3.items[0]?.payload.hasTranscriptGap, true);
      assert.equal(
        (
          page3.items[0]?.payload.observationGaps as
            | readonly { readonly code?: string }[]
            | undefined
        )?.[0]?.code,
        "delta_dropped",
      );
      assert.equal(page3.nextCursor, undefined);

      // Current turn detail stays completed and backfilled promptText + daemonVersion.
      const detailRes = await app.request("/api/v2/turns/trn_h1", {
        headers: { authorization: `Bearer ${readToken}` },
      });
      assert.equal(detailRes.status, 200);
      const detail = hubTurnDetailResponseSchema.parse(await detailRes.json());
      assert.equal(detail.turn.status, "completed");
      assert.equal(detail.turn.daemonVersion, "0.2.0");
      assert.equal(detail.turn.promptText, promptText);
      assert.equal(detail.turn.resultText, resultText);
      assert.equal(detail.turn.replyDeliveryStatus, "delivered");
      assert.equal(detail.turn.hasTranscriptGap, true);

      // turns list also exposes daemonVersion.
      const turnsRes = await app.request("/api/v2/sessions/ses_h1/turns", {
        headers: { authorization: `Bearer ${readToken}` },
      });
      assert.equal(turnsRes.status, 200);
      const turnsPage = turnsPageResponseSchema.parse(await turnsRes.json());
      assert.equal(turnsPage.items[0]?.daemonVersion, "0.2.0");
      assert.equal(turnsPage.items[1]?.daemonVersion, "0.2.0");

      // Conflicting daemonVersion or mismatched promptBlobHash -> 409 OBJECT_INVARIANT_CONFLICT.
      const badDaemonVersionFact = makeNormalizedFact({
        factId: "fct_000000000000000000001620",
        factType: "turn_observation",
        nodeId: "node-h1",
        observedAt: t0,
        subject: { sessionId: "ses_h1", turnId: "trn_h1" },
        payload: {
          turnId: "trn_h1",
          sessionId: "ses_h1",
          turnSeq: 1,
          status: "running",
          daemonVersion: "9.9.9",
          replyDeliveryStatus: "pending",
          requestedTarget: target,
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t0,
        },
      });
      const badPromptHashFact = makeNormalizedFact({
        factId: "fct_000000000000000000001621",
        factType: "turn_observation",
        nodeId: "node-h1",
        observedAt: t0,
        subject: { sessionId: "ses_h1", turnId: "trn_h1" },
        payload: {
          turnId: "trn_h1",
          sessionId: "ses_h1",
          turnSeq: 1,
          status: "running",
          replyDeliveryStatus: "pending",
          requestedTarget: target,
          effortSelection: "harness_default",
          promptText,
          promptBlobHash: sha256Hex("different prompt"),
          hasTranscriptGap: false,
          startedAt: t0,
        },
      });
      const conflictRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-h1",
          sentAt: t1,
          blobs: [],
          facts: [badDaemonVersionFact, badPromptHashFact],
        }),
      });
      assert.equal(conflictRes.status, 409);
      const conflictAck = hubIngestBatchAckSchema.parse(
        await conflictRes.json(),
      );
      assert.deepStrictEqual(
        conflictAck.conflicts.map((c) => c.reason),
        ["OBJECT_INVARIANT_CONFLICT", "OBJECT_INVARIANT_CONFLICT"],
      );
      // History still has exactly the 3 valid observations.
      const afterConflictRes = await app.request(
        "/api/v2/execution-events?recordKind=turn_observation&turnId=trn_h1",
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      const afterConflictPage = hubExecutionEventsPageResponseSchema.parse(
        await afterConflictRes.json(),
      );
      assert.equal(afterConflictPage.items.length, 3);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("defers blob-only promptBlobHash turn observations until the referenced blob is ingested", async () => {
    const { dir, dbPath } = makeTempDbPath();
    const ingestToken = "ingest-blob-secret";
    const readToken = "read-blob-secret";
    const storage = new HubStorage({ dbPath });
    const app = createHubApp({ storage, ingestToken, readToken });
    try {
      const t0 = "2026-12-20T02:10:00.000Z";
      const promptText = "blob-only prompt body";
      const promptBytes = Buffer.from(promptText, "utf8");
      const promptBlobHash = sha256Hex(promptBytes);
      const target = { harness: "mcode", model: "acme/blob" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws",
        effectiveCwd: "/tmp/ws",
        keepWorktree: false,
        worktreeRetained: false,
      };
      const sessionFact = makeNormalizedFact({
        factId: "fct_000000000000000000001630",
        factType: "session_state",
        nodeId: "node-b1",
        observedAt: t0,
        subject: { sessionId: "ses_b1" },
        payload: {
          sessionId: "ses_b1",
          nodeId: "node-b1",
          lifecycle: "open",
          summaryStatus: "running",
          executionTarget: target,
          effortSelection: "harness_default",
          allowNestedDispatch: false,
          workspace,
          archiveMode: "hub",
          nativeContextRecoverable: false,
          turnCount: 1,
          latestTurnId: "trn_b1",
          latestTurnStatus: "running",
          createdAt: t0,
          updatedAt: t0,
        },
      });
      const turnFact = makeNormalizedFact({
        factId: "fct_000000000000000000001631",
        factType: "turn_observation",
        nodeId: "node-b1",
        observedAt: t0,
        subject: { sessionId: "ses_b1", turnId: "trn_b1" },
        payload: {
          turnId: "trn_b1",
          sessionId: "ses_b1",
          turnSeq: 1,
          status: "running",
          daemonVersion: "0.2.0",
          replyDeliveryStatus: "pending",
          requestedTarget: target,
          effortSelection: "harness_default",
          promptBlobHash,
          hasTranscriptGap: false,
          startedAt: t0,
        },
      });

      const missingBlobRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-b1",
          sentAt: t0,
          blobs: [],
          facts: [sessionFact, turnFact],
        }),
      });
      assert.equal(missingBlobRes.status, 200);
      const missingAck = hubIngestBatchAckSchema.parse(
        await missingBlobRes.json(),
      );
      assert.deepStrictEqual(missingAck.unconfirmed, [
        {
          factId: turnFact.factId,
          factType: "turn_observation",
          reason: "MISSING_BLOB",
          missingId: promptBlobHash,
        },
      ]);

      const retryRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-b1",
          sentAt: t0,
          blobs: [
            {
              blobHash: promptBlobHash,
              byteLength: promptBytes.byteLength,
              encoding: "base64",
              contentBase64: promptBytes.toString("base64"),
            },
          ],
          facts: [turnFact],
        }),
      });
      assert.equal(retryRes.status, 200);
      const retryAck = hubIngestBatchAckSchema.parse(await retryRes.json());
      assert.deepStrictEqual(retryAck.unconfirmed, []);
      assert.equal(retryAck.acked.length, 1);

      const detailRes = await app.request("/api/v2/turns/trn_b1", {
        headers: { authorization: `Bearer ${readToken}` },
      });
      assert.equal(detailRes.status, 200);
      const detail = hubTurnDetailResponseSchema.parse(await detailRes.json());
      assert.equal(detail.turn.promptText, promptText);
      assert.equal(detail.turn.daemonVersion, "0.2.0");
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
