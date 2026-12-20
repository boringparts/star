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
  hubIngestBatchAckSchema,
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  type ArchiveFact,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

const INGEST_TOKEN = "tok_ingest_write_origin_api";
const READ_TOKEN = "tok_read_write_origin_api";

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

function makeFact<T extends ArchiveFact["factType"]>(input: {
  readonly factId: string;
  readonly factType: T;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly subject: Extract<ArchiveFact, { factType: T }>["subject"];
  readonly payload: Extract<ArchiveFact, { factType: T }>["payload"];
}): ArchiveFact {
  const parsedDraft = archiveFactSchema.parse({
    factId: input.factId,
    factType: input.factType,
    nodeId: input.nodeId,
    observedAt: input.observedAt,
    contentSha256: "0".repeat(64),
    subject: input.subject,
    payload: input.payload,
  });
  return {
    ...parsedDraft,
    contentSha256: computeArchiveFactContentSha256({
      factId: parsedDraft.factId,
      factType: parsedDraft.factType,
      nodeId: parsedDraft.nodeId,
      observedAt: parsedDraft.observedAt,
      subject: parsedDraft.subject,
      payload: parsedDraft.payload,
    }),
  };
}

function createTestHub() {
  const dir = mkdtempSync(path.join(tmpdir(), "star-hub-write-origin-"));
  const storage = new HubStorage({ dbPath: path.join(dir, "hub-v3.sqlite") });
  const app = createHubApp({
    storage,
    ingestToken: INGEST_TOKEN,
    readToken: READ_TOKEN,
  });
  return {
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

void describe("Hub ticketChangeOrigin bidirectional API", () => {
  void it("supports out-of-order arrival, enforces readAuth and protocol v2 header, filters strictly to file_state='written', paginates with strict cursors, and stays idempotent on retries", async () => {
    const hub = createTestHub();
    try {
      const graphId = "tg_232323232323232323232323";
      const sessionId = "ses_origin_23";
      const turnId = "trn_origin_23";
      const otherTurnId = "trn_other_23";
      const absentTurnId = "trn_missing_23";
      const absentSessionId = "ses_missing_23";

      const md07V1 =
        '---\nid: "07"\nstatus: "in_progress"\nblocked_by: []\n---\n\n# Ticket 07 v1\n';
      const md08V1 =
        '---\nid: "08"\nstatus: "open"\nblocked_by:\n  - "07"\n---\n\n# Ticket 08 v1\n';
      const blob07 = makeBlob(md07V1);
      const blob08 = makeBlob(md08V1);

      // 1. Unknown IDs return 200 empty page on unified ticket-history with protocol header.
      const missingTurnRes = await hub.app.request(
        `/api/v2/ticket-history?originTurnId=${absentTurnId}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(missingTurnRes.status, 200);
      assert.equal(
        missingTurnRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      assert.deepStrictEqual(
        hubTicketHistoryPageResponseSchema.parse(await missingTurnRes.json())
          .items,
        [],
      );
      const missingSessionRes = await hub.app.request(
        `/api/v2/ticket-history?originSessionId=${absentSessionId}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(missingSessionRes.status, 200);
      assert.equal(
        missingSessionRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      assert.deepStrictEqual(
        hubTicketHistoryPageResponseSchema.parse(await missingSessionRes.json())
          .items,
        [],
      );

      // 2. Auth enforcement: missing token -> 401, ingest token -> 403.
      const unauthRes = await hub.app.request(
        `/api/v2/ticket-history?originTurnId=${turnId}`,
      );
      assert.equal(unauthRes.status, 401);
      assert.equal(
        unauthRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const forbiddenRes = await hub.app.request(
        `/api/v2/ticket-history?originSessionId=${sessionId}`,
        { headers: auth(INGEST_TOKEN) },
      );
      assert.equal(forbiddenRes.status, 403);
      assert.equal(
        forbiddenRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      // 3. Ticket observations arrive BEFORE the session/turn facts (out-of-order).
      const statusFact = makeFact({
        factId: "obs_230000000000000000000001",
        factType: "ticket_graph_observation",
        nodeId: "node_a",
        observedAt: "2026-12-20T02:00:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          observationId: "obs_230000000000000000000001",
          operation: "status",
          replica: { copyRoot: "/repo", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_230000000000000000000001",
              seq: 1,
              ticketId: "07",
              filePath: "issues/07.md",
              fileState: "written",
              historyState: "recorded",
              statusBefore: "open",
              statusAfter: "in_progress",
              blockedByBefore: [],
              blockedByAfter: [],
              contentBlobHash: blob07.blobHash,
            },
            {
              changeId: "tch_230000000000000000000002",
              seq: 2,
              ticketId: "09",
              filePath: "issues/09.md",
              fileState: "observed",
              historyState: "recorded",
              statusBefore: "open",
              statusAfter: "open",
              blockedByBefore: [],
              blockedByAfter: [],
            },
          ],
          ticketChangeOrigin: { sessionId, turnId },
        },
      });

      const batchFact = makeFact({
        factId: "obs_230000000000000000000002",
        factType: "ticket_graph_observation",
        nodeId: "node_a",
        observedAt: "2026-12-20T02:01:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          observationId: "obs_230000000000000000000002",
          operation: "status",
          replica: { copyRoot: "/repo", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_230000000000000000000003",
              seq: 1,
              ticketId: "08",
              filePath: "issues/08.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: ["07"],
              contentBlobHash: blob08.blobHash,
            },
            {
              changeId: "tch_230000000000000000000004",
              seq: 2,
              ticketId: "10",
              filePath: "issues/10.md",
              fileState: "failed",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              error: { code: "EACCES", message: "Permission denied" },
            },
            {
              changeId: "tch_230000000000000000000005",
              seq: 3,
              ticketId: "11",
              filePath: "issues/11.md",
              fileState: "not_attempted",
              historyState: "not_attempted",
              statusAfter: "open",
              blockedByAfter: [],
            },
          ],
          ticketChangeOrigin: { sessionId, turnId },
        },
      });

      const localOriginWriteFact = makeFact({
        factId: "obs_230000000000000000000003",
        factType: "ticket_graph_observation",
        nodeId: "node_a",
        observedAt: "2026-12-20T02:02:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          observationId: "obs_230000000000000000000003",
          operation: "status",
          replica: { copyRoot: "/repo", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_230000000000000000000006",
              seq: 1,
              ticketId: "12",
              filePath: "issues/12.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
            },
          ],
        },
      });

      const firstIngest = await ingest(hub.app, {
        nodeId: "node_a",
        sentAt: "2026-12-20T02:02:05.000Z",
        blobs: [blob07, blob08],
        facts: [statusFact, batchFact, localOriginWriteFact],
      });
      assert.equal(firstIngest.status, 200);
      const firstAck = hubIngestBatchAckSchema.parse(await firstIngest.json());
      assert.equal(firstAck.acked.length, 3);
      assert.equal(firstAck.conflicts.length, 0);

      // Reverse lookup succeeds even before session/turn arrive, returning only written items.
      const page1Res = await hub.app.request(
        `/api/v2/ticket-history?originTurnId=${turnId}&limit=1&includeContent=true`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(page1Res.status, 200);
      assert.equal(
        page1Res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const page1 = hubTicketHistoryPageResponseSchema.parse(
        await page1Res.json(),
      );
      assert.equal(page1.totalCount, 2);
      assert.equal(page1.items.length, 1);
      assert.equal(page1.items[0]?.items.length, 1);
      assert.equal(page1.items[0]?.items[0]?.ticketId, "07");
      assert.equal(page1.items[0]?.items[0]?.content, md07V1);
      assert.deepStrictEqual(page1.items[0]?.items[0]?.ticketChangeOrigin, {
        sessionId,
        turnId,
      });
      assert.ok(page1.nextCursor !== undefined);

      // Reusing turn cursor with session filter must return 400 VALIDATION_ERROR.
      const badScopeCursorRes = await hub.app.request(
        `/api/v2/ticket-history?originSessionId=${sessionId}&cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(badScopeCursorRes.status, 400);
      assert.equal(
        badScopeCursorRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      // Page 2 yields ticket 08 (excluding observed 09, failed 10, not_attempted 11, originless 12).
      const page2Res = await hub.app.request(
        `/api/v2/ticket-history?originTurnId=${turnId}&limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(page2Res.status, 200);
      const page2 = hubTicketHistoryPageResponseSchema.parse(
        await page2Res.json(),
      );
      assert.equal(page2.items.length, 1);
      assert.equal(page2.items[0]?.items.length, 1);
      assert.equal(page2.items[0]?.items[0]?.ticketId, "08");
      assert.equal(page2.items[0]?.items[0]?.content, undefined);
      assert.equal(page2.nextCursor, undefined);

      // Session reverse lookup matches too (before session arrives).
      const sesBeforeRes = await hub.app.request(
        `/api/v2/ticket-history?originSessionId=${sessionId}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(sesBeforeRes.status, 200);
      const sesBefore = hubTicketHistoryPageResponseSchema.parse(
        await sesBeforeRes.json(),
      );
      assert.deepStrictEqual(
        sesBefore.items.flatMap((obs) =>
          obs.items.map((item) => item.ticketId),
        ),
        ["07", "08"],
      );

      // 4. Retrying the exact same fact is idempotent; conflicting payload is rejected with 409.
      const retryRes = await ingest(hub.app, {
        nodeId: "node_a",
        sentAt: "2026-12-20T02:02:10.000Z",
        blobs: [],
        facts: [statusFact],
      });
      assert.equal(retryRes.status, 200);
      const retryAck = hubIngestBatchAckSchema.parse(await retryRes.json());
      assert.equal(retryAck.acked[0]?.disposition, "duplicate_same_content");

      const conflictingStatusFact = makeFact({
        factId: statusFact.factId,
        factType: "ticket_graph_observation",
        nodeId: "node_a",
        observedAt: "2026-12-20T02:00:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          observationId: statusFact.factId,
          operation: "status",
          replica: { copyRoot: "/repo", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_230000000000000000000001",
              seq: 1,
              ticketId: "07",
              filePath: "issues/07.md",
              fileState: "written",
              historyState: "recorded",
              statusBefore: "open",
              statusAfter: "resolved",
              blockedByBefore: [],
              blockedByAfter: [],
              contentBlobHash: blob07.blobHash,
            },
          ],
          ticketChangeOrigin: { sessionId, turnId: otherTurnId },
        },
      });
      const conflictRes = await ingest(hub.app, {
        nodeId: "node_a",
        sentAt: "2026-12-20T02:02:15.000Z",
        blobs: [],
        facts: [conflictingStatusFact],
      });
      assert.equal(conflictRes.status, 409);

      // 5. Session and turns arrive LATER; both forward and reverse queries resolve cleanly.
      const sessionFact = makeFact({
        factId: "fct_230000000000000000000010",
        factType: "session_state",
        nodeId: "node_a",
        observedAt: "2026-12-20T01:59:00.000Z",
        subject: { sessionId },
        payload: {
          sessionId,
          nodeId: "node_a",
          lifecycle: "open",
          summaryStatus: "running",
          executionTarget: { harness: "mcode", model: "acme/model" },
          effortSelection: "harness_default",
          allowNestedDispatch: false,
          workspace: {
            mode: "inherit",
            requestedCwd: "/repo",
            effectiveCwd: "/repo",
            worktreeRetained: false,
            keepWorktree: false,
          },
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.test",
          nativeContextRecoverable: true,
          turnCount: 2,
          createdAt: "2026-12-20T01:59:00.000Z",
          updatedAt: "2026-12-20T02:03:00.000Z",
        },
      });

      const turnFact = makeFact({
        factId: "fct_230000000000000000000011",
        factType: "turn_observation",
        nodeId: "node_a",
        observedAt: "2026-12-20T02:03:00.000Z",
        subject: { sessionId, turnId },
        payload: {
          turnId,
          sessionId,
          turnSeq: 1,
          status: "completed",
          requestedTarget: { harness: "mcode", model: "acme/model" },
          effortSelection: "harness_default",
          replyDeliveryStatus: "no_reply_body",
          hasTranscriptGap: false,
          startedAt: "2026-12-20T01:59:30.000Z",
          endedAt: "2026-12-20T02:03:00.000Z",
        },
      });

      const otherTurnFact = makeFact({
        factId: "fct_230000000000000000000012",
        factType: "turn_observation",
        nodeId: "node_a",
        observedAt: "2026-12-20T02:04:00.000Z",
        subject: { sessionId, turnId: otherTurnId },
        payload: {
          turnId: otherTurnId,
          sessionId,
          turnSeq: 2,
          status: "completed",
          requestedTarget: { harness: "mcode", model: "acme/model" },
          effortSelection: "harness_default",
          replyDeliveryStatus: "no_reply_body",
          hasTranscriptGap: false,
          startedAt: "2026-12-20T02:03:30.000Z",
          endedAt: "2026-12-20T02:04:00.000Z",
        },
      });

      const execIngest = await ingest(hub.app, {
        nodeId: "node_a",
        sentAt: "2026-12-20T02:04:05.000Z",
        blobs: [],
        facts: [sessionFact, turnFact, otherTurnFact],
      });
      assert.equal(execIngest.status, 200);

      // Reusing cursor from turnId on another existing turnId must return 400 VALIDATION_ERROR.
      const badIdCursorRes = await hub.app.request(
        `/api/v2/ticket-history?originTurnId=${otherTurnId}&cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(badIdCursorRes.status, 400);
      assert.equal(
        badIdCursorRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      // Existing turn with zero writes returns 200 empty page.
      const emptyTurnRes = await hub.app.request(
        `/api/v2/ticket-history?originTurnId=${otherTurnId}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(emptyTurnRes.status, 200);
      const emptyTurn = hubTicketHistoryPageResponseSchema.parse(
        await emptyTurnRes.json(),
      );
      assert.equal(emptyTurn.totalCount, 0);
      assert.deepStrictEqual(emptyTurn.items, []);

      // Forward queries preserve ticketChangeOrigin and keep conflict untouched.
      const histRes = await hub.app.request(
        `/api/v2/ticket-history?ticketGraphId=${graphId}&ticketId=07`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(histRes.status, 200);
      const hist = hubTicketHistoryPageResponseSchema.parse(
        await histRes.json(),
      );
      assert.equal(hist.items.length, 1);
      assert.equal(hist.items[0]?.items[0]?.statusAfter, "in_progress");
      assert.deepStrictEqual(hist.items[0]?.items[0]?.ticketChangeOrigin, {
        sessionId,
        turnId,
      });

      const obsDetailRes = await hub.app.request(
        `/api/v2/ticket-observations/${statusFact.factId}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(obsDetailRes.status, 200);
      const obsDetail = hubTicketObservationDetailResponseSchema.parse(
        await obsDetailRes.json(),
      );
      assert.deepStrictEqual(obsDetail.ticketChangeOrigin, {
        sessionId,
        turnId,
      });

      const obsListRes = await hub.app.request(
        `/api/v2/ticket-history?ticketGraphId=${graphId}`,
        { headers: auth(READ_TOKEN) },
      );
      assert.equal(obsListRes.status, 200);
      const obsList = hubTicketHistoryPageResponseSchema.parse(
        await obsListRes.json(),
      );
      const listedStatus = obsList.items.find(
        (item) => item.factId === statusFact.factId,
      );
      const listedLocal = obsList.items.find(
        (item) => item.factId === localOriginWriteFact.factId,
      );
      assert.deepStrictEqual(listedStatus?.ticketChangeOrigin, {
        sessionId,
        turnId,
      });
      assert.equal(listedLocal?.ticketChangeOrigin, undefined);

      // Re-check reverse count after retry & conflict: still exactly 2 unique changes.
      const finalTurnRes = await hub.app.request(
        `/api/v2/ticket-history?originTurnId=${turnId}`,
        { headers: auth(READ_TOKEN) },
      );
      const finalTurn = hubTicketHistoryPageResponseSchema.parse(
        await finalTurnRes.json(),
      );
      assert.equal(finalTurn.totalCount, 2);
      assert.deepStrictEqual(
        finalTurn.items.flatMap((obs) =>
          obs.items.map((item) => item.ticketId),
        ),
        ["07", "08"],
      );
    } finally {
      hub.cleanup();
    }
  });
});
