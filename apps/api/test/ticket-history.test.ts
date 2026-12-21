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
  hubTicketGraphsPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  type ArchiveFact,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

const INGEST_TOKEN = "tok_ingest_ticket_history_test";
const READ_TOKEN = "tok_read_ticket_history_test";

function sha256Hex(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function makeBlob(text: string) {
  const bytes = Buffer.from(text, "utf8");
  return {
    blobHash: sha256Hex(text),
    byteLength: bytes.byteLength,
    encoding: "base64" as const,
    contentBase64: bytes.toString("base64"),
  };
}

function makeTicketFact(input: {
  readonly factId: string;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly ticketGraphId: string;
  readonly payload: Extract<
    ArchiveFact,
    { factType: "ticket_graph_observation" }
  >["payload"];
}) {
  const envelope = {
    factId: input.factId,
    factType: "ticket_graph_observation" as const,
    nodeId: input.nodeId,
    observedAt: input.observedAt,
    subject: { ticketGraphId: input.ticketGraphId },
    payload: input.payload,
  };
  return {
    ...envelope,
    contentSha256: computeArchiveFactContentSha256(envelope),
  };
}

function createTestHub() {
  const dir = mkdtempSync(path.join(tmpdir(), "star-hub-ticket-history-"));
  const dbPath = path.join(dir, "hub.sqlite");
  const storage = new HubStorage({ dbPath });
  const app = createHubApp({
    storage,
    ingestToken: INGEST_TOKEN,
    readToken: READ_TOKEN,
  });
  return {
    dbPath,
    storage,
    app,
    cleanup() {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function ingest(
  app: ReturnType<typeof createHubApp>,
  body: {
    readonly nodeId: string;
    readonly sentAt: string;
    readonly blobs: readonly ReturnType<typeof makeBlob>[];
    readonly facts: readonly ArchiveFact[];
  },
) {
  return await app.request("/api/v2/ingest/batch", {
    method: "POST",
    headers: {
      ...auth(INGEST_TOKEN),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

void describe("Hub unified GET /api/v2/ticket-history API", () => {
  void it("attributes origin only to written items, filters intersections with a single EXISTS, keeps zero-item/gap observations, paginates by original observedAt across replicas, and removes legacy routes", async () => {
    const hub = createTestHub();
    try {
      const graphA = "tg_111111111111111111111111";
      const graphB = "tg_222222222222222222222222";
      const sessionId = "ses_hist_11";
      const turnId = "trn_hist_11";

      const md01A =
        '---\nid: "01"\nstatus: "in_progress"\nblocked_by: []\n---\n\n# Ticket 01 wt-a\n';
      const md01B =
        '---\nid: "01"\nstatus: "resolved"\nblocked_by: []\n---\n\n# Ticket 01 node-b\n';
      const md1A =
        '---\nid: "1"\nstatus: "open"\nblocked_by: ["01"]\n---\n\n# Ticket 1 distinct\n';
      const md02Unchanged =
        '---\nid: "02"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 02 unchanged\n';
      const mdSyncMentions01 =
        '---\nid: "01"\nstatus: "in_progress"\nblocked_by: []\n---\n\n# Ticket 01 synced\n';

      const blob01A = makeBlob(md01A);
      const blob01B = makeBlob(md01B);
      const blob1A = makeBlob(md1A);
      const blob02Unchanged = makeBlob(md02Unchanged);
      const blobSync01 = makeBlob(mdSyncMentions01);

      // 1. init with 0 items and partial_write (no manifestTicketIds)
      const initFact = makeTicketFact({
        factId: "fct_110000000000000000000001",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:00:00.000Z",
        ticketGraphId: graphA,
        payload: {
          operation: "init",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphA,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [],
        },
      });

      // 2. Empty directory complete sync (manifestTicketIds: [], items: [])
      const emptySyncFact = makeTicketFact({
        factId: "fct_110000000000000000000002",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:01:00.000Z",
        ticketGraphId: graphB,
        payload: {
          operation: "sync",
          replica: { copyRoot: "/wt-empty", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphB,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "complete_manifest",
          manifestTicketIds: [],
          items: [],
        },
      });

      // 3. Mixed batch status write from sessionId/turnId:
      //    seq 1: ticket "01" written
      //    seq 2: ticket "02" observed (unchanged)
      //    seq 3: ticket "03" failed
      //    seq 4: ticket "04" not_attempted
      //    seq 5: ticket "1" written (distinct from "01")
      const mixedStatusFact = makeTicketFact({
        factId: "fct_110000000000000000000003",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:02:00.000Z",
        ticketGraphId: graphA,
        payload: {
          operation: "status",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          completeness: "partial_write",
          ticketChangeOrigin: { sessionId, turnId },
          items: [
            {
              changeId: "tch_110000000000000000000001",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written",
              historyState: "recorded",
              statusBefore: "open",
              statusAfter: "in_progress",
              blockedByBefore: [],
              blockedByAfter: [],
              contentBlobHash: blob01A.blobHash,
            },
            {
              changeId: "tch_110000000000000000000002",
              seq: 2,
              ticketId: "02",
              filePath: "issues/02.md",
              fileState: "observed",
              historyState: "recorded",
              statusBefore: "open",
              statusAfter: "open",
              blockedByBefore: [],
              blockedByAfter: [],
              contentBlobHash: blob02Unchanged.blobHash,
            },
            {
              changeId: "tch_110000000000000000000003",
              seq: 3,
              ticketId: "03",
              filePath: "issues/03.md",
              fileState: "failed",
              historyState: "failed",
              error: {
                code: "TICKET_WRITE_FAILED",
                message: "Simulated disk error.",
              },
            },
            {
              changeId: "tch_110000000000000000000004",
              seq: 4,
              ticketId: "04",
              filePath: "issues/04.md",
              fileState: "not_attempted",
              historyState: "recorded",
            },
            {
              changeId: "tch_110000000000000000000005",
              seq: 5,
              ticketId: "1",
              filePath: "issues/1.md",
              fileState: "written",
              historyState: "recorded",
              statusBefore: "open",
              statusAfter: "open",
              blockedByBefore: ["01"],
              blockedByAfter: ["01"],
              contentBlobHash: blob1A.blobHash,
            },
          ],
        },
      });

      // 4. Sync with a directory read gap (no origin)
      const gapSyncFact = makeTicketFact({
        factId: "fct_110000000000000000000004",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:03:00.000Z",
        ticketGraphId: graphA,
        payload: {
          operation: "sync",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphA,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "incomplete_gap",
          gaps: [
            {
              code: "TICKET_READ_GAP",
              message: "Could not read issues/99.md",
              filePath: "issues/99.md",
            },
          ],
          items: [
            {
              changeId: "tch_110000000000000000000006",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "observed",
              historyState: "recorded",
              statusAfter: "in_progress",
              blockedByAfter: [],
              contentBlobHash: blobSync01.blobHash,
            },
          ],
        },
      });

      // 5. Cross-node delayed upload of ticket "01" with earlier observedAt and different content
      const nodeBDelayedDepsFact = makeTicketFact({
        factId: "fct_110000000000000000000005",
        nodeId: "node_b",
        observedAt: "2026-12-20T01:01:30.000Z",
        ticketGraphId: graphA,
        payload: {
          operation: "deps",
          replica: { copyRoot: "/wt-b", configPath: "star-tickets.json" },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_110000000000000000000007",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "resolved",
              blockedByBefore: ["02"],
              blockedByAfter: [],
              contentBlobHash: blob01B.blobHash,
            },
          ],
        },
      });

      // Ingest node_a first, then node_b later (out of observation order).
      const ingestA = await ingest(hub.app, {
        nodeId: "node_a",
        sentAt: "2026-12-20T01:05:00.000Z",
        blobs: [blob01A, blob1A, blob02Unchanged, blobSync01],
        facts: [initFact, emptySyncFact, mixedStatusFact, gapSyncFact],
      });
      assert.equal(ingestA.status, 200, await ingestA.clone().text());
      assert.equal(
        hubIngestBatchAckSchema.parse(await ingestA.json()).acked.length,
        4,
      );

      const ingestB = await ingest(hub.app, {
        nodeId: "node_b",
        sentAt: "2026-12-20T02:00:00.000Z",
        blobs: [blob01B],
        facts: [nodeBDelayedDepsFact],
      });
      assert.equal(ingestB.status, 200);

      // Auth & protocol header separation on unified endpoint.
      const unauthRes = await hub.app.request("/api/v2/ticket-history");
      assert.equal(unauthRes.status, 401);
      assert.equal(
        unauthRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const forbiddenRes = await hub.app.request("/api/v2/ticket-history", {
        headers: auth(INGEST_TOKEN),
      });
      assert.equal(forbiddenRes.status, 403);
      assert.equal(
        forbiddenRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      // No item filter preserves 0-item init, empty sync, and gaps in descending original observedAt order.
      const page1Res = await hub.app.request("/api/v2/ticket-history?limit=2", {
        headers: auth(READ_TOKEN),
      });
      assert.equal(page1Res.status, 200);
      const page1 = hubTicketHistoryPageResponseSchema.parse(
        await page1Res.json(),
      );
      assert.equal(page1.totalCount, 5);
      assert.deepStrictEqual(
        page1.items.map((obs) => obs.factId),
        [gapSyncFact.factId, mixedStatusFact.factId],
      );
      assert.equal(page1.items[0]?.gaps?.length, 1);
      assert.equal(page1.items[0]?.gaps?.[0]?.code, "TICKET_READ_GAP");
      assert.equal(page1.items[1]?.totalItemsCount, 5);
      assert.ok(page1.nextCursor !== undefined);

      // Reusing cursor with different filter fails with 400.
      const badCursorRes = await hub.app.request(
        `/api/v2/ticket-history?ticketGraphId=${graphA}&cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(badCursorRes.status, 400);

      const page2Res = await hub.app.request(
        `/api/v2/ticket-history?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: auth(READ_TOKEN) },
      );
      const page2 = hubTicketHistoryPageResponseSchema.parse(
        await page2Res.json(),
      );
      assert.deepStrictEqual(
        page2.items.map((obs) => obs.factId),
        [nodeBDelayedDepsFact.factId, emptySyncFact.factId],
      );
      assert.equal(page2.items[1]?.manifestTicketIdsCount, 0);
      assert.equal(page2.items[1]?.totalItemsCount, 0);
      assert.ok(page2.nextCursor !== undefined);

      const page3Res = await hub.app.request(
        `/api/v2/ticket-history?limit=2&cursor=${encodeURIComponent(page2.nextCursor)}`,
        { headers: auth(READ_TOKEN) },
      );
      const page3 = hubTicketHistoryPageResponseSchema.parse(
        await page3Res.json(),
      );
      assert.deepStrictEqual(
        page3.items.map((obs) => obs.factId),
        [initFact.factId],
      );
      assert.equal(page3.items[0]?.completeness, "partial_write");
      assert.equal(page3.items[0]?.manifestTicketIdsCount, undefined);
      assert.equal(page3.items[0]?.totalItemsCount, 0);
      assert.equal(page3.nextCursor, undefined);

      // Filter by ticketId="01" preserves leading zeros and returns only matching items descending across replicas with contents.
      const t01Res = await hub.app.request(
        `/api/v2/ticket-history?ticketId=01&includeContent=true`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(t01Res.status, 200);
      const t01 = hubTicketHistoryPageResponseSchema.parse(await t01Res.json());
      assert.deepStrictEqual(
        t01.items.map((obs) => obs.factId),
        [
          gapSyncFact.factId,
          mixedStatusFact.factId,
          nodeBDelayedDepsFact.factId,
        ],
      );
      assert.equal(t01.items[0]?.items[0]?.ticketChangeOrigin, undefined);
      assert.equal(t01.items[1]?.totalItemsCount, 5);
      assert.deepStrictEqual(
        t01.items[1]?.items.map((item) => item.ticketId),
        ["01"],
      );
      assert.equal(t01.items[1]?.items[0]?.content, md01A);
      assert.deepStrictEqual(t01.items[1]?.items[0]?.ticketChangeOrigin, {
        sessionId,
        turnId,
      });
      assert.equal(t01.items[2]?.items[0]?.content, md01B);

      // Filter by ticketId="02" returns the unchanged item with NO ticketChangeOrigin.
      const t02Res = await hub.app.request(
        `/api/v2/ticket-history?ticketId=02`,
        { headers: auth(READ_TOKEN) },
      );
      const t02 = hubTicketHistoryPageResponseSchema.parse(await t02Res.json());
      assert.equal(t02.totalCount, 1);
      assert.equal(t02.items[0]?.items[0]?.fileState, "observed");
      assert.equal(t02.items[0]?.items[0]?.ticketChangeOrigin, undefined);

      // Reverse origin lookup WITHOUT ticketGraphId returns ONLY written items ("01" and "1").
      const byTurnRes = await hub.app.request(
        `/api/v2/ticket-history?originTurnId=${turnId}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(byTurnRes.status, 200);
      const byTurn = hubTicketHistoryPageResponseSchema.parse(
        await byTurnRes.json(),
      );
      assert.equal(byTurn.totalCount, 1);
      assert.equal(byTurn.items[0]?.factId, mixedStatusFact.factId);
      assert.equal(byTurn.items[0]?.totalItemsCount, 5);
      assert.deepStrictEqual(
        byTurn.items[0]?.items.map((item) => item.ticketId),
        ["01", "1"],
      );

      // Combined intersection: ticketId="02" (observed) AND originTurnId=turnId MUST return empty 200.
      const intersectMissRes = await hub.app.request(
        `/api/v2/ticket-history?ticketId=02&originTurnId=${turnId}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(intersectMissRes.status, 200);
      const intersectMiss = hubTicketHistoryPageResponseSchema.parse(
        await intersectMissRes.json(),
      );
      assert.equal(intersectMiss.totalCount, 0);
      assert.deepStrictEqual(intersectMiss.items, []);

      // Drill down via factId to recover full batch context (all 5 items).
      const detailRes = await hub.app.request(
        `/api/v2/ticket-observations/${byTurn.items[0].factId}?includeContent=true`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(detailRes.status, 200);
      const detail = hubTicketObservationDetailResponseSchema.parse(
        await detailRes.json(),
      );
      assert.equal(detail.items.length, 5);
      assert.deepStrictEqual(
        detail.items.map((item) => item.fileState),
        ["written", "observed", "failed", "not_attempted", "written"],
      );

      // Missing detail still returns 404.
      const missingDetailRes = await hub.app.request(
        "/api/v2/ticket-observations/fct_missing_11",
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(missingDetailRes.status, 404);

      // Preserved graphs listing.
      const graphsRes = await hub.app.request("/api/v2/ticket-graphs", {
        headers: auth(READ_TOKEN),
      });
      assert.equal(graphsRes.status, 200);
      assert.equal(
        hubTicketGraphsPageResponseSchema.parse(await graphsRes.json())
          .totalCount,
        2,
      );

      // Legacy routes are removed and return 404 with protocol header.
      for (const removedPath of [
        `/api/v2/ticket-graphs/${graphA}/tickets/01/history`,
        "/api/v2/ticket-observations",
        `/api/v2/turns/${turnId}/ticket-changes`,
        `/api/v2/sessions/${sessionId}/ticket-changes`,
      ]) {
        const res = await hub.app.request(removedPath, {
          headers: auth(READ_TOKEN),
        });
        assert.equal(res.status, 404, `Expected 404 for ${removedPath}`);
        assert.equal(
          res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
          HUB_ARCHIVE_PROTOCOL_VERSION,
        );
      }

      // Raw ticket_export must not attach ticketChangeOrigin to non-written items.
      const exportLines = [...hub.storage.iterateTicketExportRecords({})];
      const item02Export = exportLines.find(
        (rec) => rec.recordType === "ticket_change" && rec.ticketId === "02",
      );
      assert.equal(item02Export?.recordType, "ticket_change");
      assert.equal(item02Export?.ticketChangeOrigin, undefined);
      const item03Export = exportLines.find(
        (rec) => rec.recordType === "ticket_change" && rec.ticketId === "03",
      );
      assert.equal(item03Export?.ticketChangeOrigin, undefined);
      const item04Export = exportLines.find(
        (rec) => rec.recordType === "ticket_change" && rec.ticketId === "04",
      );
      assert.equal(item04Export?.ticketChangeOrigin, undefined);

      // Verify raw SQL storage wrote NULL origin_* for non-written items.
      const db = new DatabaseSync(hub.dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare(
            "SELECT ticket_id, file_state, origin_session_id, origin_turn_id FROM hub_ticket_items WHERE observation_fact_id = ? ORDER BY seq ASC",
          )
          .all(mixedStatusFact.factId)
          .map((row) => ({ ...(row as Record<string, unknown>) }));
        assert.deepStrictEqual(rows, [
          {
            ticket_id: "01",
            file_state: "written",
            origin_session_id: sessionId,
            origin_turn_id: turnId,
          },
          {
            ticket_id: "02",
            file_state: "observed",
            origin_session_id: null,
            origin_turn_id: null,
          },
          {
            ticket_id: "03",
            file_state: "failed",
            origin_session_id: null,
            origin_turn_id: null,
          },
          {
            ticket_id: "04",
            file_state: "not_attempted",
            origin_session_id: null,
            origin_turn_id: null,
          },
          {
            ticket_id: "1",
            file_state: "written",
            origin_session_id: sessionId,
            origin_turn_id: turnId,
          },
        ]);
      } finally {
        db.close();
      }

      // Even if a pre-existing DB row carried origin_* on a non-written item,
      // read/export projections must suppress ticketChangeOrigin.
      const rwDb = new DatabaseSync(hub.dbPath);
      try {
        rwDb
          .prepare(
            "UPDATE hub_ticket_items SET origin_session_id = ?, origin_turn_id = ? WHERE observation_fact_id = ? AND ticket_id = '02'",
          )
          .run(sessionId, turnId, mixedStatusFact.factId);
      } finally {
        rwDb.close();
      }
      const pollutedRes = await hub.app.request(
        `/api/v2/ticket-history?ticketId=02`,
        { headers: auth(READ_TOKEN) },
      );
      const polluted = hubTicketHistoryPageResponseSchema.parse(
        await pollutedRes.json(),
      );
      assert.equal(polluted.items[0]?.items[0]?.ticketChangeOrigin, undefined);
      const pollutedIntersectRes = await hub.app.request(
        `/api/v2/ticket-history?ticketId=02&originTurnId=${turnId}`,
        { headers: auth(READ_TOKEN) },
      );
      const pollutedIntersect = hubTicketHistoryPageResponseSchema.parse(
        await pollutedIntersectRes.json(),
      );
      assert.equal(pollutedIntersect.totalCount, 0);
      assert.deepStrictEqual(pollutedIntersect.items, []);
      const pollutedExport = [
        ...hub.storage.iterateTicketExportRecords({}),
      ].find(
        (rec) => rec.recordType === "ticket_change" && rec.ticketId === "02",
      );
      assert.equal(pollutedExport?.recordType, "ticket_change");
      assert.equal(pollutedExport?.ticketChangeOrigin, undefined);
    } finally {
      hub.cleanup();
    }
  });

  void it("paginates descending with stable same-millisecond tie-breaking and idempotent retries", async () => {
    const hub = createTestHub();
    try {
      const graphId = "tg_333333333333333333333333";
      const sameTs = "2026-12-20T05:00:00.000Z";
      const makeInitFact = (factId: string, observedAt: string) =>
        makeTicketFact({
          factId,
          nodeId: "node_tie",
          observedAt,
          ticketGraphId: graphId,
          payload: {
            operation: "init",
            replica: { copyRoot: "/wt-tie", configPath: "star-tickets.json" },
            graphConfig: {
              ticketGraphId: graphId,
              ticketsDir: "issues",
              completedStatuses: ["resolved"],
            },
            completeness: "partial_write",
            items: [],
          },
        });

      const factOlder = makeInitFact(
        "fct_tie_older",
        "2026-12-20T04:59:59.999Z",
      );
      const factSameA = makeInitFact("fct_tie_a", sameTs);
      const factSameB = makeInitFact("fct_tie_b", sameTs);
      const factSameC = makeInitFact("fct_tie_c", sameTs);
      const factNewer = makeInitFact(
        "fct_tie_newer",
        "2026-12-20T05:00:00.001Z",
      );

      // Ingest out of order and retry factSameB with identical content.
      const res1 = await ingest(hub.app, {
        nodeId: "node_tie",
        sentAt: "2026-12-20T05:01:00.000Z",
        blobs: [],
        facts: [factSameB, factOlder, factNewer, factSameA, factSameC],
      });
      assert.equal(res1.status, 200);
      const retryRes = await ingest(hub.app, {
        nodeId: "node_tie",
        sentAt: "2026-12-20T05:01:05.000Z",
        blobs: [],
        facts: [factSameB],
      });
      assert.equal(retryRes.status, 200);
      assert.equal(
        hubIngestBatchAckSchema.parse(await retryRes.json()).acked[0]
          ?.disposition,
        "duplicate_same_content",
      );

      const collected: string[] = [];
      let cursor: string | undefined;
      do {
        const qs = new URLSearchParams({
          ticketGraphId: graphId,
          limit: "2",
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const pageRes = await hub.app.request(
          `/api/v2/ticket-history?${qs.toString()}`,
          { headers: auth(READ_TOKEN) },
        );
        assert.equal(pageRes.status, 200);
        const page = hubTicketHistoryPageResponseSchema.parse(
          await pageRes.json(),
        );
        assert.equal(page.totalCount, 5);
        collected.push(...page.items.map((obs) => obs.factId));
        cursor = page.nextCursor;
      } while (cursor !== undefined);

      assert.deepStrictEqual(collected, [
        "fct_tie_newer",
        "fct_tie_c",
        "fct_tie_b",
        "fct_tie_a",
        "fct_tie_older",
      ]);
    } finally {
      hub.cleanup();
    }
  });
});
