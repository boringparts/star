import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  computeArchiveFactContentSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubGraphTicketsPageResponseSchema,
  hubIngestBatchAckSchema,
  hubTicketGraphsPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  type ArchiveFact,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

const INGEST_TOKEN = "tok_ingest_tickets_test";
const READ_TOKEN = "tok_read_tickets_test";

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
  const dir = mkdtempSync(path.join(tmpdir(), "star-hub-tickets-test-"));
  const storage = new HubStorage({ dbPath: path.join(dir, "hub-v2.sqlite") });
  const app = createHubApp({
    storage,
    ingestToken: INGEST_TOKEN,
    readToken: READ_TOKEN,
  });
  return {
    app,
    storage,
    cleanup() {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

void describe("Hub ticket_graph_observation ingest and read API", () => {
  void it("ingests init, partial writes, batch partial failures, handles MISSING_BLOB, idempotent retries, conflicts, and serves paginated reads", async () => {
    const hub = createTestHub();
    try {
      const graphId = "tg_0123456789abcdef01234567";
      const md01V1 =
        '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# First\nSee https://example.invalid/doc and ./missing.txt\n';
      const md01V2 =
        '---\nid: "01"\nstatus: "resolved"\nblocked_by: []\n---\n\n# First\nSee https://example.invalid/doc and ./missing.txt\n';
      const md1 =
        '---\nid: "1"\nstatus: "open"\nblocked_by: ["01"]\n---\n\n# Leading zero distinct\n';
      const blob01V1 = makeBlob(md01V1);
      const blob01V2 = makeBlob(md01V2);
      const blob1 = makeBlob(md1);

      const initFact = makeTicketFact({
        factId: "obs_000000000000000000000001",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:00:00.000Z",
        ticketGraphId: graphId,
        payload: {
          observationId: "obs_000000000000000000000001",
          operation: "init",
          replica: { copyRoot: "/repo-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "complete_manifest",
          manifestTicketIds: [],
          items: [],
        },
      });

      const create01Fact = makeTicketFact({
        factId: "obs_000000000000000000000002",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:01:00.000Z",
        ticketGraphId: graphId,
        payload: {
          observationId: "obs_000000000000000000000002",
          operation: "create",
          replica: { copyRoot: "/repo-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_000000000000000000000002",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob01V1.blobHash,
            },
          ],
        },
      });

      // Missing blob must leave fact unconfirmed while acknowledging valid sibling initFact.
      const firstRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node_a",
          sentAt: "2026-12-20T01:01:05.000Z",
          blobs: [],
          facts: [initFact, create01Fact],
        }),
      });
      assert.equal(firstRes.status, 200);
      assert.equal(
        firstRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const firstAck = hubIngestBatchAckSchema.parse(await firstRes.json());
      assert.deepStrictEqual(
        firstAck.acked.map((a) => a.factId),
        [initFact.factId],
      );
      assert.deepStrictEqual(firstAck.unconfirmed, [
        {
          factId: create01Fact.factId,
          factType: "ticket_graph_observation",
          reason: "MISSING_BLOB",
          missingId: blob01V1.blobHash,
        },
      ]);

      // Retry with blob + batch partial failure + leading-zero distinct ticket "1" + status update for "01".
      const batchFact = makeTicketFact({
        factId: "obs_000000000000000000000003",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:02:00.000Z",
        ticketGraphId: graphId,
        payload: {
          observationId: "obs_000000000000000000000003",
          operation: "batch",
          replica: { copyRoot: "/repo-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_000000000000000000000031",
              seq: 1,
              ref: "t_one",
              ticketId: "1",
              filePath: "issues/1.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: ["01"],
              contentBlobHash: blob1.blobHash,
            },
            {
              changeId: "tch_000000000000000000000032",
              seq: 2,
              ref: "t_two",
              ticketId: "02",
              filePath: "issues/02.md",
              fileState: "failed",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              error: {
                code: "TICKET_STORAGE_ERROR",
                message: "Permission denied",
              },
            },
            {
              changeId: "tch_000000000000000000000033",
              seq: 3,
              ref: "t_three",
              ticketId: "03",
              filePath: "issues/03.md",
              fileState: "not_attempted",
              historyState: "not_attempted",
              statusAfter: "open",
              blockedByAfter: [],
            },
          ],
        },
      });

      const statusFact = makeTicketFact({
        factId: "obs_000000000000000000000004",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:03:00.000Z",
        ticketGraphId: graphId,
        payload: {
          observationId: "obs_000000000000000000000004",
          operation: "status",
          replica: { copyRoot: "/repo-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_000000000000000000000041",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written",
              historyState: "recorded",
              statusBefore: "open",
              statusAfter: "resolved",
              blockedByBefore: [],
              blockedByAfter: [],
              contentBlobHash: blob01V2.blobHash,
            },
          ],
        },
      });

      const secondRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node_a",
          sentAt: "2026-12-20T01:03:05.000Z",
          blobs: [blob01V1, blob01V2, blob1],
          facts: [initFact, create01Fact, batchFact, statusFact],
        }),
      });
      assert.equal(secondRes.status, 200);
      const secondAck = hubIngestBatchAckSchema.parse(await secondRes.json());
      assert.equal(secondAck.acked.length, 4);
      assert.equal(
        secondAck.acked.find((a) => a.factId === initFact.factId)?.disposition,
        "duplicate_same_content",
      );
      assert.equal(secondAck.conflicts.length, 0);

      // Same factId with tampered content returns 409 and preserves original record.
      const conflictingInit = makeTicketFact({
        factId: initFact.factId,
        nodeId: "node_a",
        observedAt: "2026-12-20T01:00:00.000Z",
        ticketGraphId: graphId,
        payload: {
          ...initFact.payload,
          replica: { copyRoot: "/tampered", configPath: "star-tickets.json" },
        },
      });
      const conflictRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node_a",
          sentAt: "2026-12-20T01:04:00.000Z",
          blobs: [],
          facts: [conflictingInit],
        }),
      });
      assert.equal(conflictRes.status, 409);
      const conflictAck = hubIngestBatchAckSchema.parse(
        await conflictRes.json(),
      );
      assert.equal(
        conflictAck.conflicts[0]?.reason,
        "FACT_ID_CONTENT_CONFLICT",
      );

      // Auth protection: ingest token rejected on read endpoints.
      const forbiddenRes = await hub.app.request("/api/v2/ticket-graphs", {
        headers: authHeaders(INGEST_TOKEN),
      });
      assert.equal(forbiddenRes.status, 403);

      // 1. GET /api/v2/ticket-graphs
      const graphsRes = await hub.app.request("/api/v2/ticket-graphs", {
        headers: authHeaders(READ_TOKEN),
      });
      assert.equal(graphsRes.status, 200);
      assert.equal(
        graphsRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const graphs = hubTicketGraphsPageResponseSchema.parse(
        await graphsRes.json(),
      );
      assert.equal(graphs.totalCount, 1);
      assert.equal(graphs.items[0]?.ticketGraphId, graphId);
      assert.equal(graphs.items[0]?.observationsCount, 4);
      assert.equal(graphs.items[0]?.replicas[0]?.copyRoot, "/repo-a");

      // 2. GET /api/v2/ticket-graphs/:id/tickets (paginated, "01" and "1" stay distinct)
      const ticketsP1Res = await hub.app.request(
        `/api/v2/ticket-graphs/${graphId}/tickets?limit=2`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(ticketsP1Res.status, 200);
      const ticketsP1 = hubGraphTicketsPageResponseSchema.parse(
        await ticketsP1Res.json(),
      );
      assert.equal(ticketsP1.totalCount, 4);
      assert.ok(ticketsP1.nextCursor !== undefined);
      const ticketsP2Res = await hub.app.request(
        `/api/v2/ticket-graphs/${graphId}/tickets?limit=2&cursor=${encodeURIComponent(ticketsP1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      const ticketsP2 = hubGraphTicketsPageResponseSchema.parse(
        await ticketsP2Res.json(),
      );
      const allIds = [...ticketsP1.items, ...ticketsP2.items].map(
        (item) => item.ticketId,
      );
      assert.deepStrictEqual(allIds, ["01", "02", "03", "1"]);
      assert.equal(ticketsP1.items[0]?.status, "resolved");
      assert.equal(ticketsP1.items[1]?.fileState, "failed");
      assert.equal(ticketsP2.items[0]?.fileState, "not_attempted");
      assert.equal(ticketsP2.items[1]?.status, "open");

      // 3. GET /api/v2/ticket-history?ticketGraphId=:id&ticketId=01&includeContent=true (paginated)
      const histP1Res = await hub.app.request(
        `/api/v2/ticket-history?ticketGraphId=${graphId}&ticketId=01&includeContent=true&limit=1`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(histP1Res.status, 200);
      const histP1 = hubTicketHistoryPageResponseSchema.parse(
        await histP1Res.json(),
      );
      assert.equal(histP1.totalCount, 2);
      assert.equal(histP1.items[0]?.items[0]?.statusAfter, "open");
      assert.equal(histP1.items[0]?.items[0]?.content, md01V1);
      assert.ok(histP1.nextCursor !== undefined);
      const histP2Res = await hub.app.request(
        `/api/v2/ticket-history?ticketGraphId=${graphId}&ticketId=01&includeContent=true&limit=1&cursor=${encodeURIComponent(histP1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      const histP2 = hubTicketHistoryPageResponseSchema.parse(
        await histP2Res.json(),
      );
      assert.equal(histP2.items[0]?.items[0]?.statusBefore, "open");
      assert.equal(histP2.items[0]?.items[0]?.statusAfter, "resolved");
      assert.equal(histP2.items[0]?.items[0]?.content, md01V2);

      // 4. GET /api/v2/ticket-history (filtered by time window)
      const obsRes = await hub.app.request(
        `/api/v2/ticket-history?ticketGraphId=${graphId}&from=2026-12-20T01:02:00.000Z&to=2026-12-20T01:03:00.000Z`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(obsRes.status, 200);
      const obsPage = hubTicketHistoryPageResponseSchema.parse(
        await obsRes.json(),
      );
      assert.deepStrictEqual(
        obsPage.items.map((o) => o.factId),
        [batchFact.factId, statusFact.factId],
      );

      // 5. GET /api/v2/ticket-observations/:factId?includeContent=true
      const detailRes = await hub.app.request(
        `/api/v2/ticket-observations/${batchFact.factId}?includeContent=true`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(detailRes.status, 200);
      const detail = hubTicketObservationDetailResponseSchema.parse(
        await detailRes.json(),
      );
      assert.equal(detail.items.length, 3);
      assert.equal(detail.items[0]?.ref, "t_one");
      assert.equal(detail.items[0]?.fileState, "written");
      assert.equal(detail.items[0]?.content, md1);
      assert.equal(detail.items[1]?.fileState, "failed");
      assert.equal(detail.items[1]?.error?.code, "TICKET_STORAGE_ERROR");
      assert.equal(detail.items[2]?.fileState, "not_attempted");

      // Missing graph list & observation detail return 404; unmatched ticket-history filter returns 200 empty list.
      assert.equal(
        (
          await hub.app.request("/api/v2/ticket-graphs/tg_missing/tickets", {
            headers: authHeaders(READ_TOKEN),
          })
        ).status,
        404,
      );
      const missingTicketRes = await hub.app.request(
        `/api/v2/ticket-history?ticketGraphId=${graphId}&ticketId=999`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingTicketRes.status, 200);
      assert.deepStrictEqual(
        hubTicketHistoryPageResponseSchema.parse(await missingTicketRes.json())
          .items,
        [],
      );
      assert.equal(
        (
          await hub.app.request("/api/v2/ticket-observations/obs_missing", {
            headers: authHeaders(READ_TOKEN),
          })
        ).status,
        404,
      );

      // Mismatched cursor returns 400 VALIDATION_ERROR.
      const badCursorRes = await hub.app.request(
        `/api/v2/ticket-history?ticketGraphId=${graphId}&ticketId=01&cursor=${encodeURIComponent(ticketsP1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(badCursorRes.status, 400);
    } finally {
      hub.cleanup();
    }
  });
});
