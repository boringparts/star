import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  archiveFactSchema,
  computeArchiveFactContentSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubDispatchedPageResponseSchema,
  hubIngestBatchAckSchema,
  hubSessionDetailResponseSchema,
  hubSessionsResponseSchema,
  hubTurnDetailResponseSchema,
  turnsPageResponseSchema,
  type ArchiveFact,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

const INGEST_TOKEN = "ingest-dispatch-secret";
const READ_TOKEN = "read-dispatch-secret";

function makeTempDbPath(): { readonly dir: string; readonly dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "star-hub-dispatch-origin-"));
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

function baseWorkspace() {
  return {
    mode: "inherit" as const,
    requestedCwd: "/tmp/repo",
    effectiveCwd: "/tmp/repo",
    keepWorktree: false,
    worktreeRetained: false,
  };
}

function baseTarget() {
  return { harness: "mcode", model: "acme/review-v1" };
}

void describe("Hub v2 dispatchOrigin index and reverse lookup endpoints", () => {
  void it("supports out-of-order ingestion, forward/reverse lookups, session-only origin, live childArchived, auth, protocol header, and restart persistence", async () => {
    const { dir, dbPath } = makeTempDbPath();
    let storage = new HubStorage({ dbPath });
    let app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    try {
      const t0 = "2026-12-20T04:00:00.000Z";
      const t1 = "2026-12-20T04:00:01.000Z";
      const t2 = "2026-12-20T04:00:02.000Z";
      const t3 = "2026-12-20T04:00:03.000Z";

      // 1. Ingest child BEFORE parent arrives (out-of-order).
      const childSessionFact = makeNormalizedFact({
        factId: "fct_000000000000000000002201",
        factType: "session_state",
        nodeId: "node-do-1",
        observedAt: t1,
        subject: { sessionId: "ses_child_1" },
        payload: {
          sessionId: "ses_child_1",
          nodeId: "node-do-1",
          lifecycle: "open",
          summaryStatus: "created",
          executionTarget: baseTarget(),
          effortSelection: "harness_default",
          workspace: baseWorkspace(),
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
          allowNestedDispatch: false,
          dispatchOrigin: {
            sessionId: "ses_parent_1",
            turnId: "trn_parent_1",
          },
          nativeContextRecoverable: false,
          turnCount: 0,
          createdAt: t1,
          updatedAt: t1,
        },
      });
      const childTurnFact = makeNormalizedFact({
        factId: "fct_000000000000000000002202",
        factType: "turn_observation",
        nodeId: "node-do-1",
        observedAt: t2,
        subject: { sessionId: "ses_child_1", turnId: "trn_child_1" },
        payload: {
          turnId: "trn_child_1",
          sessionId: "ses_child_1",
          turnSeq: 1,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: baseTarget(),
          effortSelection: "harness_default",
          dispatchOrigin: {
            sessionId: "ses_parent_1",
            turnId: "trn_parent_1",
          },
          promptText: "Review ticket 04 without rewriting prompt",
          resultText: "Looks good",
          hasTranscriptGap: false,
          startedAt: t2,
          endedAt: t3,
        },
      });
      // Session-only origin (parent authorized, turnId unknown -> must NOT guess parentTurnId).
      const childSessionOnlyOriginFact = makeNormalizedFact({
        factId: "fct_000000000000000000002203",
        factType: "session_state",
        nodeId: "node-do-1",
        observedAt: t2,
        subject: { sessionId: "ses_child_2" },
        payload: {
          sessionId: "ses_child_2",
          nodeId: "node-do-1",
          lifecycle: "open",
          summaryStatus: "created",
          executionTarget: baseTarget(),
          effortSelection: "harness_default",
          workspace: baseWorkspace(),
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
          allowNestedDispatch: false,
          dispatchOrigin: {
            sessionId: "ses_parent_1",
          },
          nativeContextRecoverable: false,
          turnCount: 0,
          createdAt: t2,
          updatedAt: t2,
        },
      });

      const childIngestRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-do-1",
          sentAt: t3,
          blobs: [],
          facts: [childSessionFact, childTurnFact, childSessionOnlyOriginFact],
        }),
      });
      assert.equal(childIngestRes.status, 200);
      assert.equal(
        childIngestRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const childAck = hubIngestBatchAckSchema.parse(
        await childIngestRes.json(),
      );
      assert.equal(childAck.acked.length, 3);
      assert.equal(childAck.conflicts.length, 0);

      // Auth & protocol checks on the new read endpoints.
      const unauthRes = await app.request(
        "/api/v2/sessions/ses_parent_1/dispatched",
      );
      assert.equal(unauthRes.status, 401);
      assert.equal(
        unauthRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const ingestOnReadRes = await app.request(
        "/api/v2/turns/trn_parent_1/dispatched",
        { headers: { authorization: `Bearer ${INGEST_TOKEN}` } },
      );
      assert.equal(ingestOnReadRes.status, 403);
      assert.equal(
        ingestOnReadRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      // Unknown parent absent from both main and index tables -> 404.
      const missingSessionRes = await app.request(
        "/api/v2/sessions/ses_missing_999/dispatched",
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(missingSessionRes.status, 404);
      assert.equal(
        missingSessionRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const missingTurnRes = await app.request(
        "/api/v2/turns/trn_missing_999/dispatched",
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(missingTurnRes.status, 404);
      assert.equal(
        missingTurnRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      // Parent has NOT arrived yet, yet reverse lookup succeeds via hub_dispatch_origins.
      const parentSesBeforeRes = await app.request(
        "/api/v2/sessions/ses_parent_1/dispatched",
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(parentSesBeforeRes.status, 200);
      assert.equal(
        parentSesBeforeRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const parentSesBefore = hubDispatchedPageResponseSchema.parse(
        await parentSesBeforeRes.json(),
      );
      assert.equal(parentSesBefore.scope, "session");
      assert.equal(parentSesBefore.scopeId, "ses_parent_1");
      assert.deepStrictEqual(parentSesBefore.items, [
        {
          childSessionId: "ses_child_1",
          parentSessionId: "ses_parent_1",
          parentTurnId: "trn_parent_1",
          nodeId: "node-do-1",
          observedAt: t1,
          sourceFactId: "fct_000000000000000000002201",
          childArchived: true,
        },
        {
          childSessionId: "ses_child_1",
          childTurnId: "trn_child_1",
          parentSessionId: "ses_parent_1",
          parentTurnId: "trn_parent_1",
          nodeId: "node-do-1",
          observedAt: t2,
          sourceFactId: "fct_000000000000000000002202",
          childArchived: true,
        },
        {
          childSessionId: "ses_child_2",
          parentSessionId: "ses_parent_1",
          nodeId: "node-do-1",
          observedAt: t2,
          sourceFactId: "fct_000000000000000000002203",
          childArchived: true,
        },
      ]);

      // Turn-level reverse lookup excludes session-only origin (no parentTurnId guessed).
      const parentTurnBeforeRes = await app.request(
        "/api/v2/turns/trn_parent_1/dispatched",
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(parentTurnBeforeRes.status, 200);
      const parentTurnBefore = hubDispatchedPageResponseSchema.parse(
        await parentTurnBeforeRes.json(),
      );
      assert.equal(parentTurnBefore.scope, "turn");
      assert.equal(parentTurnBefore.items.length, 2);
      assert.equal(
        parentTurnBefore.items.some((i) => i.childSessionId === "ses_child_2"),
        false,
      );

      // 2. Now ingest parent session and turn (delayed arrival).
      const parentSessionFact = makeNormalizedFact({
        factId: "fct_000000000000000000002204",
        factType: "session_state",
        nodeId: "node-do-1",
        observedAt: t0,
        subject: { sessionId: "ses_parent_1" },
        payload: {
          sessionId: "ses_parent_1",
          nodeId: "node-do-1",
          lifecycle: "open",
          summaryStatus: "idle",
          executionTarget: baseTarget(),
          effortSelection: "harness_default",
          workspace: baseWorkspace(),
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
          allowNestedDispatch: true,
          nativeContextRecoverable: true,
          turnCount: 1,
          latestTurnId: "trn_parent_1",
          latestTurnStatus: "completed",
          createdAt: t0,
          updatedAt: t3,
        },
      });
      const parentTurnFact = makeNormalizedFact({
        factId: "fct_000000000000000000002205",
        factType: "turn_observation",
        nodeId: "node-do-1",
        observedAt: t0,
        subject: { sessionId: "ses_parent_1", turnId: "trn_parent_1" },
        payload: {
          turnId: "trn_parent_1",
          sessionId: "ses_parent_1",
          turnSeq: 1,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: baseTarget(),
          effortSelection: "harness_default",
          promptText: "Delegate review",
          resultText: "Delegated",
          hasTranscriptGap: false,
          startedAt: t0,
          endedAt: t3,
        },
      });
      const parentIngestRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-do-1",
          sentAt: t3,
          blobs: [],
          facts: [parentSessionFact, parentTurnFact],
        }),
      });
      assert.equal(parentIngestRes.status, 200);

      // Forward lookups return archived dispatchOrigin on session and turn details.
      const parentSesDetail = hubSessionDetailResponseSchema.parse(
        await (
          await app.request("/api/v2/sessions/ses_parent_1", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(parentSesDetail.session.allowNestedDispatch, true);

      const sessionsList = hubSessionsResponseSchema.parse(
        await (
          await app.request("/api/v2/sessions?nodeId=node-do-1", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(
        sessionsList.items.find((s) => s.sessionId === "ses_parent_1")
          ?.allowNestedDispatch,
        true,
      );
      assert.equal(
        sessionsList.items.find((s) => s.sessionId === "ses_child_1")
          ?.allowNestedDispatch,
        false,
      );

      const childSesDetail = hubSessionDetailResponseSchema.parse(
        await (
          await app.request("/api/v2/sessions/ses_child_1", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(childSesDetail.session.allowNestedDispatch, false);
      assert.deepStrictEqual(childSesDetail.session.dispatchOrigin, {
        sessionId: "ses_parent_1",
        turnId: "trn_parent_1",
      });
      assert.deepStrictEqual(childSesDetail.latestTurn?.dispatchOrigin, {
        sessionId: "ses_parent_1",
        turnId: "trn_parent_1",
      });

      const childTurnsPage = turnsPageResponseSchema.parse(
        await (
          await app.request("/api/v2/sessions/ses_child_1/turns", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(childTurnsPage.items.length, 1);
      assert.deepStrictEqual(childTurnsPage.items[0]?.dispatchOrigin, {
        sessionId: "ses_parent_1",
        turnId: "trn_parent_1",
      });

      const parentExportRes = await app.request(
        "/api/v2/export/execution?sessionId=ses_parent_1",
        {
          headers: { authorization: `Bearer ${READ_TOKEN}` },
        },
      );
      assert.equal(parentExportRes.status, 200);
      const exportRecords = (await parentExportRes.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const exportedParentSession = exportRecords.find(
        (rec) =>
          rec.recordType === "session" && rec.sessionId === "ses_parent_1",
      ) as { readonly allowNestedDispatch?: boolean } | undefined;
      assert.equal(exportedParentSession?.allowNestedDispatch, true);

      // Flipping immutable allowNestedDispatch on an existing session conflicts.
      const conflictingNestedFact = makeNormalizedFact({
        factId: "fct_000000000000000000002299",
        factType: "session_state",
        nodeId: "node-do-1",
        observedAt: t3,
        subject: { sessionId: "ses_parent_1" },
        payload: {
          ...(
            parentSessionFact as Extract<
              ArchiveFact,
              { factType: "session_state" }
            >
          ).payload,
          allowNestedDispatch: false,
        },
      });
      const nestedConflictRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-do-1",
          sentAt: t3,
          blobs: [],
          facts: [conflictingNestedFact],
        }),
      });
      assert.equal(nestedConflictRes.status, 409);
      const nestedConflictAck = hubIngestBatchAckSchema.parse(
        await nestedConflictRes.json(),
      );
      assert.equal(
        nestedConflictAck.conflicts[0]?.reason,
        "OBJECT_INVARIANT_CONFLICT",
      );
      const childSes2Detail = hubSessionDetailResponseSchema.parse(
        await (
          await app.request("/api/v2/sessions/ses_child_2", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.deepStrictEqual(childSes2Detail.session.dispatchOrigin, {
        sessionId: "ses_parent_1",
      });
      assert.equal(childSes2Detail.session.dispatchOrigin?.turnId, undefined);

      const childTurnDetail = hubTurnDetailResponseSchema.parse(
        await (
          await app.request("/api/v2/turns/trn_child_1", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.deepStrictEqual(childTurnDetail.turn.dispatchOrigin, {
        sessionId: "ses_parent_1",
        turnId: "trn_parent_1",
      });
      assert.equal(
        childTurnDetail.turn.promptText,
        "Review ticket 04 without rewriting prompt",
      );

      // 3. Reopen SQLite and verify persistence + cursor pagination across tie-break timestamps.
      storage.close();
      storage = new HubStorage({ dbPath });
      app = createHubApp({
        storage,
        ingestToken: INGEST_TOKEN,
        readToken: READ_TOKEN,
      });

      const page1 = hubDispatchedPageResponseSchema.parse(
        await (
          await app.request(
            "/api/v2/sessions/ses_parent_1/dispatched?limit=1",
            {
              headers: { authorization: `Bearer ${READ_TOKEN}` },
            },
          )
        ).json(),
      );
      assert.equal(page1.items.length, 1);
      assert.equal(
        page1.items[0]?.sourceFactId,
        "fct_000000000000000000002201",
      );
      assert.ok(page1.nextCursor !== undefined);

      const page2 = hubDispatchedPageResponseSchema.parse(
        await (
          await app.request(
            `/api/v2/sessions/ses_parent_1/dispatched?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          )
        ).json(),
      );
      assert.equal(page2.items.length, 1);
      assert.equal(
        page2.items[0]?.sourceFactId,
        "fct_000000000000000000002202",
      );
      assert.ok(page2.nextCursor !== undefined);

      const page3 = hubDispatchedPageResponseSchema.parse(
        await (
          await app.request(
            `/api/v2/sessions/ses_parent_1/dispatched?limit=1&cursor=${encodeURIComponent(page2.nextCursor)}`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          )
        ).json(),
      );
      assert.equal(page3.items.length, 1);
      assert.equal(
        page3.items[0]?.sourceFactId,
        "fct_000000000000000000002203",
      );
      assert.equal(page3.nextCursor, undefined);

      // Cross-scope & forged cursors must return 400 VALIDATION_ERROR.
      const wrongScopeRes = await app.request(
        `/api/v2/turns/trn_parent_1/dispatched?cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(wrongScopeRes.status, 400);
      assert.equal(
        wrongScopeRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const wrongParentRes = await app.request(
        `/api/v2/sessions/ses_child_1/dispatched?cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(wrongParentRes.status, 400);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("reflects live childArchived false -> true, keeps retransmission idempotent, rejects conflicting origin invariants, and backfills missing origin from late observations", async () => {
    const { dir, dbPath } = makeTempDbPath();
    const storage = new HubStorage({ dbPath });
    const app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    try {
      const t0 = "2026-12-20T04:10:00.000Z";
      const t1 = "2026-12-20T04:10:05.000Z";

      // Seed an index row for a child not yet archived to verify childArchived flips false -> true live.
      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare(
          `INSERT INTO hub_dispatch_origins (
            child_session_id, child_turn_id, parent_session_id, parent_turn_id,
            node_id, observed_at, observed_at_ms, source_fact_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ses_late_child",
          "",
          "ses_parent_cf",
          "trn_parent_cf",
          "node-cf-1",
          t0,
          Date.parse(t0),
          "fct_000000000000000000002210",
        );
      rawDb.close();

      const beforeArrive = hubDispatchedPageResponseSchema.parse(
        await (
          await app.request("/api/v2/sessions/ses_parent_cf/dispatched", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(beforeArrive.items.length, 1);
      assert.equal(beforeArrive.items[0]?.childArchived, false);

      // Ingest the child session_state with matching dispatchOrigin -> idempotent on index row, flips childArchived true.
      const childFact = makeNormalizedFact({
        factId: "fct_000000000000000000002210",
        factType: "session_state",
        nodeId: "node-cf-1",
        observedAt: t0,
        subject: { sessionId: "ses_late_child" },
        payload: {
          sessionId: "ses_late_child",
          nodeId: "node-cf-1",
          lifecycle: "open",
          summaryStatus: "created",
          executionTarget: baseTarget(),
          effortSelection: "harness_default",
          workspace: baseWorkspace(),
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
          allowNestedDispatch: false,
          dispatchOrigin: {
            sessionId: "ses_parent_cf",
            turnId: "trn_parent_cf",
          },
          nativeContextRecoverable: false,
          turnCount: 0,
          createdAt: t0,
          updatedAt: t0,
        },
      });
      // Conflicting fact for the same child_session_id claiming a different parentSessionId.
      const conflictFact = makeNormalizedFact({
        factId: "fct_000000000000000000002211",
        factType: "session_state",
        nodeId: "node-cf-1",
        observedAt: t1,
        subject: { sessionId: "ses_late_child" },
        payload: {
          sessionId: "ses_late_child",
          nodeId: "node-cf-1",
          lifecycle: "open",
          summaryStatus: "created",
          executionTarget: baseTarget(),
          effortSelection: "harness_default",
          workspace: baseWorkspace(),
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
          allowNestedDispatch: false,
          dispatchOrigin: {
            sessionId: "ses_other_parent",
            turnId: "trn_other_parent",
          },
          nativeContextRecoverable: false,
          turnCount: 0,
          createdAt: t0,
          updatedAt: t1,
        },
      });
      // Valid sibling terminal turn arriving WITHOUT dispatchOrigin, followed by late running turn WITH dispatchOrigin.
      const terminalNoOrigin = makeNormalizedFact({
        factId: "fct_000000000000000000002212",
        factType: "turn_observation",
        nodeId: "node-cf-1",
        observedAt: t1,
        subject: { sessionId: "ses_late_child", turnId: "trn_late_child" },
        payload: {
          turnId: "trn_late_child",
          sessionId: "ses_late_child",
          turnSeq: 1,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: baseTarget(),
          effortSelection: "harness_default",
          resultText: "done",
          hasTranscriptGap: false,
          startedAt: t0,
          endedAt: t1,
        },
      });
      const batch1Res = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-cf-1",
          sentAt: t1,
          blobs: [],
          facts: [childFact, conflictFact, terminalNoOrigin],
        }),
      });
      assert.equal(batch1Res.status, 409);
      const ack1 = hubIngestBatchAckSchema.parse(await batch1Res.json());
      assert.deepStrictEqual(ack1.acked.map((a) => a.factId).toSorted(), [
        "fct_000000000000000000002210",
        "fct_000000000000000000002212",
      ]);
      assert.equal(ack1.conflicts.length, 1);
      assert.equal(ack1.conflicts[0]?.factId, "fct_000000000000000000002211");
      assert.equal(ack1.conflicts[0]?.reason, "OBJECT_INVARIANT_CONFLICT");

      const afterArrive = hubDispatchedPageResponseSchema.parse(
        await (
          await app.request("/api/v2/sessions/ses_parent_cf/dispatched", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(afterArrive.items.length, 1);
      assert.equal(afterArrive.items[0]?.childArchived, true);
      assert.equal(afterArrive.items[0]?.parentSessionId, "ses_parent_cf");

      // Retransmit exact childFact -> idempotent duplicate_same_content.
      const retryRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-cf-1",
          sentAt: t1,
          blobs: [],
          facts: [childFact],
        }),
      });
      assert.equal(retryRes.status, 200);
      const retryAck = hubIngestBatchAckSchema.parse(await retryRes.json());
      assert.equal(retryAck.acked[0]?.disposition, "duplicate_same_content");

      // Late running turn WITH dispatchOrigin backfills hub_turns.dispatch_origin_json + index
      // without regressing terminal completed status.
      const lateRunningWithOrigin = makeNormalizedFact({
        factId: "fct_000000000000000000002213",
        factType: "turn_observation",
        nodeId: "node-cf-1",
        observedAt: t0,
        subject: { sessionId: "ses_late_child", turnId: "trn_late_child" },
        payload: {
          turnId: "trn_late_child",
          sessionId: "ses_late_child",
          turnSeq: 1,
          status: "running",
          replyDeliveryStatus: "pending",
          requestedTarget: baseTarget(),
          effortSelection: "harness_default",
          promptText: "original task",
          dispatchOrigin: {
            sessionId: "ses_parent_cf",
            turnId: "trn_parent_cf",
          },
          hasTranscriptGap: false,
          startedAt: t0,
        },
      });
      const backfillRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-cf-1",
          sentAt: t1,
          blobs: [],
          facts: [lateRunningWithOrigin],
        }),
      });
      assert.equal(backfillRes.status, 200);

      const turnDetail = hubTurnDetailResponseSchema.parse(
        await (
          await app.request("/api/v2/turns/trn_late_child", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(turnDetail.turn.status, "completed");
      assert.equal(turnDetail.turn.replyDeliveryStatus, "delivered");
      assert.deepStrictEqual(turnDetail.turn.dispatchOrigin, {
        sessionId: "ses_parent_cf",
        turnId: "trn_parent_cf",
      });

      const turnDispatched = hubDispatchedPageResponseSchema.parse(
        await (
          await app.request("/api/v2/turns/trn_parent_cf/dispatched", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(turnDispatched.items.length, 2);
      assert.equal(turnDispatched.items[1]?.childTurnId, "trn_late_child");
      assert.equal(turnDispatched.items[1]?.childArchived, true);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
