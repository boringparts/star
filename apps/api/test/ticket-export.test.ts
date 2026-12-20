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
  hubTicketGraphsPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  ticketExportRecordSchema,
  type ArchiveFact,
  type TicketExportRecord,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

const INGEST_TOKEN = "tok_ingest_ticket_export_test";
const READ_TOKEN = "tok_read_ticket_export_test";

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
  const envelope = {
    factId: input.factId,
    factType: input.factType,
    nodeId: input.nodeId,
    observedAt: input.observedAt,
    subject: input.subject,
    payload: input.payload,
  };
  return {
    ...envelope,
    contentSha256: computeArchiveFactContentSha256(envelope),
  } as ArchiveFact;
}

function createTestHub() {
  const dir = mkdtempSync(path.join(tmpdir(), "star-hub-ticket-export-"));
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

function parseNdjson(body: string): TicketExportRecord[] {
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed
    .split("\n")
    .map((line) => ticketExportRecordSchema.parse(JSON.parse(line)));
}

void describe("GET /api/v2/export/tickets and multi-replica isolation", () => {
  void it("streams ticket observations and decompressed ticket changes within [from, to] by original observedAt, excluding adjacent execution records and validating auth/query params", async () => {
    const hub = createTestHub();
    try {
      const graphA = "tg_aaaaaaaaaaaaaaaaaaaaaaaa";
      const graphB = "tg_bbbbbbbbbbbbbbbbbbbbbbbb";
      const md07 =
        '---\nid: "07"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 07\nUTF-8 content: 甲乙丙\n';
      const md08 =
        '---\nid: "08"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 08\nFull markdown body\n';
      const prompt = "Review ticket 07 at the same timestamp";
      const blob07 = makeBlob(md07);
      const blob08 = makeBlob(md08);
      const blobPrompt = makeBlob(prompt);

      const obsEarly = makeFact({
        factId: "obs_100000000000000000000001",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: "2026-12-20T01:00:00.000Z",
        subject: { ticketGraphId: graphA },
        payload: {
          observationId: "obs_100000000000000000000001",
          operation: "status",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphA,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_100000000000000000000001",
              seq: 1,
              ticketId: "07",
              filePath: "issues/07.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob07.blobHash,
            },
          ],
        },
      });

      const obsSyncComplete = makeFact({
        factId: "obs_100000000000000000000002",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: "2026-12-20T02:00:00.000Z",
        subject: { ticketGraphId: graphA },
        payload: {
          observationId: "obs_100000000000000000000002",
          operation: "sync",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphA,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "complete_manifest",
          manifestTicketIds: ["07", "08"],
          items: [
            {
              changeId: "tch_100000000000000000000021",
              seq: 1,
              ticketId: "07",
              filePath: "issues/07.md",
              fileState: "observed",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob07.blobHash,
            },
            {
              changeId: "tch_100000000000000000000022",
              seq: 2,
              ticketId: "08",
              filePath: "issues/08.md",
              fileState: "observed",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob08.blobHash,
            },
          ],
          ticketChangeOrigin: { sessionId: "ses_1", turnId: "trn_1" },
        },
      });

      // Uploaded much later (05:00Z) with original observedAt inside window (02:30Z).
      const obsBackfilledGap = makeFact({
        factId: "obs_100000000000000000000003",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: "2026-12-20T02:30:00.000Z",
        subject: { ticketGraphId: graphA },
        payload: {
          observationId: "obs_100000000000000000000003",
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
              code: "TICKET_STORAGE_ERROR",
              filePath: "issues/08.md",
              message: "EACCES",
            },
          ],
          items: [
            {
              changeId: "tch_100000000000000000000031",
              seq: 1,
              ticketId: "07",
              filePath: "issues/07.md",
              fileState: "observed",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob07.blobHash,
            },
          ],
        },
      });

      // Independent graph (re-initialized from copied tickets dir) inside same window.
      const obsIndependent = makeFact({
        factId: "obs_100000000000000000000004",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: "2026-12-20T02:15:00.000Z",
        subject: { ticketGraphId: graphB },
        payload: {
          observationId: "obs_100000000000000000000004",
          operation: "init",
          replica: { copyRoot: "/wt-reused", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphB,
            ticketsDir: "issues",
            completedStatuses: ["done"],
          },
          completeness: "partial_write",
          items: [],
        },
      });

      // Adjacent execution records at the exact same timestamp (02:00Z) must NOT leak into ticket export.
      const sessionFact = makeFact({
        factId: "fct_session_adj_1",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-20T02:00:00.000Z",
        subject: { sessionId: "ses_1" },
        payload: {
          sessionId: "ses_1",
          nodeId: "node-a",
          lifecycle: "open",
          summaryStatus: "running",
          executionTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          allowNestedDispatch: false,
          workspace: {
            mode: "inherit",
            requestedCwd: "/wt-a",
            effectiveCwd: "/wt-a",
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "hub",
          archiveHubUrl: "http://hub.local",
          nativeContextRecoverable: true,
          turnCount: 1,
          latestTurnId: "trn_1",
          latestTurnStatus: "running",
          createdAt: "2026-12-20T02:00:00.000Z",
          updatedAt: "2026-12-20T02:00:00.000Z",
        },
      });
      const turnFact = makeFact({
        factId: "fct_turn_adj_1",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: "2026-12-20T02:00:00.000Z",
        subject: { sessionId: "ses_1", turnId: "trn_1" },
        payload: {
          turnId: "trn_1",
          sessionId: "ses_1",
          turnSeq: 1,
          status: "completed",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          promptBlobHash: blobPrompt.blobHash,
          replyDeliveryStatus: "no_reply_body",
          hasTranscriptGap: false,
          startedAt: "2026-12-20T02:00:00.000Z",
          endedAt: "2026-12-20T02:00:01.000Z",
        },
      });

      // Ingest initial batch (with execution facts at exact overlapping timestamps).
      const batch1 = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-a",
          sentAt: "2026-12-20T02:20:00.000Z",
          blobs: [blob07, blob08, blobPrompt],
          facts: [
            obsEarly,
            obsSyncComplete,
            obsIndependent,
            sessionFact,
            turnFact,
          ],
        }),
      });
      assert.equal(batch1.status, 200);

      // Ingest offline-backfilled observation much later (05:00Z).
      const batch2 = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-a",
          sentAt: "2026-12-20T05:00:00.000Z",
          blobs: [blob07],
          facts: [obsBackfilledGap],
        }),
      });
      assert.equal(batch2.status, 200);

      // Auth protection: missing token -> 401, ingest token -> 403.
      assert.equal(
        (await hub.app.request("/api/v2/export/tickets")).status,
        401,
      );
      assert.equal(
        (
          await hub.app.request("/api/v2/export/tickets", {
            headers: { authorization: `Bearer ${INGEST_TOKEN}` },
          })
        ).status,
        403,
      );

      // Validation: missing timezone offset or from > to -> 400.
      const noOffsetRes = await hub.app.request(
        "/api/v2/export/tickets?from=2026-12-20T02:00:00",
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(noOffsetRes.status, 400);
      assert.equal(
        noOffsetRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const invertedRes = await hub.app.request(
        "/api/v2/export/tickets?from=2026-12-20T03:00:00Z&to=2026-12-20T02:00:00Z",
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(invertedRes.status, 400);

      // Window [02:00Z, 02:30Z] with explicit +00:00 offset for graphA includes sync + backfilled gap,
      // excludes early (01:00Z), excludes forked graphB (02:15Z), and excludes session/turn facts.
      const exportRes = await hub.app.request(
        `/api/v2/export/tickets?nodeId=node-a&ticketGraphId=${graphA}&from=2026-12-20T02:00:00%2B00:00&to=2026-12-20T02:30:00Z`,
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(exportRes.status, 200);
      assert.equal(
        exportRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      assert.match(
        exportRes.headers.get("content-type") ?? "",
        /application\/x-ndjson/u,
      );
      const records = parseNdjson(await exportRes.text());
      assert.equal(records.length, 5);
      assert.deepStrictEqual(
        records.map((r) => r.recordType),
        [
          "ticket_graph_observation",
          "ticket_change",
          "ticket_change",
          "ticket_graph_observation",
          "ticket_change",
        ],
      );
      const obs1 = records[0]!;
      assert.equal(obs1.recordType, "ticket_graph_observation");
      assert.equal(obs1.factId, obsSyncComplete.factId);
      assert.equal(obs1.completeness, "complete_manifest");
      assert.deepStrictEqual(obs1.manifestTicketIds, ["07", "08"]);
      assert.deepStrictEqual(obs1.ticketChangeOrigin, {
        sessionId: "ses_1",
        turnId: "trn_1",
      });
      const ch07 = records[1]!;
      assert.equal(ch07.recordType, "ticket_change");
      assert.equal(ch07.ticketId, "07");
      assert.equal(ch07.markdownText, md07);
      // `sync` items have fileState="observed" and must never inherit observation-level write origin.
      assert.equal(ch07.ticketChangeOrigin, undefined);
      const obs2 = records[3]!;
      assert.equal(obs2.recordType, "ticket_graph_observation");
      assert.equal(obs2.factId, obsBackfilledGap.factId);
      assert.equal(obs2.completeness, "incomplete_gap");
      assert.equal(obs2.manifestTicketIds, undefined);
      assert.equal(obs2.gaps?.[0]?.filePath, "issues/08.md");

      // Export graphB stays independent of graphA and records only the init definition.
      const independentExportRes = await hub.app.request(
        `/api/v2/export/tickets?ticketGraphId=${graphB}`,
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(independentExportRes.status, 200);
      const independentRecords = parseNdjson(await independentExportRes.text());
      assert.equal(independentRecords.length, 1);
      assert.equal(
        independentRecords[0]?.recordType,
        "ticket_graph_observation",
      );
      assert.equal(independentRecords[0]?.operation, "init");
      assert.equal(independentRecords[0]?.completeness, "partial_write");
      assert.equal(independentRecords[0]?.manifestTicketIds, undefined);
      assert.deepStrictEqual(
        independentRecords[0]?.graphConfig?.completedStatuses,
        ["done"],
      );
      assert.equal(
        "previousTicketGraphId" in (independentRecords[0] ?? {}),
        false,
      );

      // Empty time window returns 200 with 0 bytes.
      const emptyRes = await hub.app.request(
        "/api/v2/export/tickets?from=2027-01-01T00:00:00Z&to=2027-01-02T00:00:00Z",
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(emptyRes.status, 200);
      assert.equal(await emptyRes.text(), "");
    } finally {
      hub.cleanup();
    }
  });

  void it("isolates two worktree replicas sharing the same nodeId and ticketGraphId so absent_in_latest_manifest on one never alters the other", async () => {
    const hub = createTestHub();
    try {
      const graphId = "tg_cccccccccccccccccccccccc";
      const md07 = "---\nid: '07'\nstatus: 'open'\n---\n\n# 07\n";
      const md08 = "---\nid: '08'\nstatus: 'open'\n---\n\n# 08\n";
      const blob07 = makeBlob(md07);
      const blob08 = makeBlob(md08);

      const repAWrite08 = makeFact({
        factId: "obs_200000000000000000000001",
        factType: "ticket_graph_observation",
        nodeId: "node-shared",
        observedAt: "2026-12-20T03:00:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          observationId: "obs_200000000000000000000001",
          operation: "status",
          replica: { copyRoot: "/wt-1", configPath: "star-tickets.json" },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_200000000000000000000001",
              seq: 1,
              ticketId: "08",
              filePath: "issues/08.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob08.blobHash,
            },
          ],
        },
      });
      const repBWrite08 = makeFact({
        factId: "obs_200000000000000000000002",
        factType: "ticket_graph_observation",
        nodeId: "node-shared",
        observedAt: "2026-12-20T03:00:05.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          observationId: "obs_200000000000000000000002",
          operation: "status",
          replica: { copyRoot: "/wt-2", configPath: "star-tickets.json" },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_200000000000000000000002",
              seq: 1,
              ticketId: "08",
              filePath: "issues/08.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob08.blobHash,
            },
          ],
        },
      });
      // Replica /wt-1 complete sync omits 08 -> marks 08 absent ONLY in /wt-1.
      const repASyncWithout08 = makeFact({
        factId: "obs_200000000000000000000003",
        factType: "ticket_graph_observation",
        nodeId: "node-shared",
        observedAt: "2026-12-20T03:01:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          observationId: "obs_200000000000000000000003",
          operation: "sync",
          replica: { copyRoot: "/wt-1", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "complete_manifest",
          manifestTicketIds: ["07"],
          items: [
            {
              changeId: "tch_200000000000000000000003",
              seq: 1,
              ticketId: "07",
              filePath: "issues/07.md",
              fileState: "observed",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob07.blobHash,
            },
          ],
        },
      });
      // Replica /wt-2 incomplete sync fails reading 08 -> must NOT mark 08 absent in /wt-2!
      const repBIncompleteSync = makeFact({
        factId: "obs_200000000000000000000004",
        factType: "ticket_graph_observation",
        nodeId: "node-shared",
        observedAt: "2026-12-20T03:02:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          observationId: "obs_200000000000000000000004",
          operation: "sync",
          replica: { copyRoot: "/wt-2", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "incomplete_gap",
          gaps: [
            {
              code: "TICKET_STORAGE_ERROR",
              filePath: "issues/08.md",
              message: "EACCES",
            },
          ],
          items: [],
        },
      });

      const res = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-shared",
          sentAt: "2026-12-20T03:02:05.000Z",
          blobs: [blob07, blob08],
          facts: [
            repAWrite08,
            repBWrite08,
            repASyncWithout08,
            repBIncompleteSync,
          ],
        }),
      });
      assert.equal(res.status, 200);

      const graphs = hubTicketGraphsPageResponseSchema.parse(
        await (
          await hub.app.request("/api/v2/ticket-graphs", {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(graphs.items[0]?.replicas.length, 2);

      const heads = hubGraphTicketsPageResponseSchema.parse(
        await (
          await hub.app.request(`/api/v2/ticket-graphs/${graphId}/tickets`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      const wt1Zero8 = heads.items.find(
        (h) => h.copyRoot === "/wt-1" && h.ticketId === "08",
      );
      const wt2Zero8 = heads.items.find(
        (h) => h.copyRoot === "/wt-2" && h.ticketId === "08",
      );
      assert.equal(wt1Zero8?.absentInLatestManifest, true);
      assert.equal(wt2Zero8?.absentInLatestManifest, false);

      const wt2Obs = hubTicketHistoryPageResponseSchema.parse(
        await (
          await hub.app.request(
            `/api/v2/ticket-history?ticketGraphId=${graphId}&copyRoot=${encodeURIComponent("/wt-2")}`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          )
        ).json(),
      );
      assert.deepStrictEqual(
        wt2Obs.items.map((o) => o.completeness),
        ["partial_write", "incomplete_gap"],
      );
    } finally {
      hub.cleanup();
    }
  });

  void it("recomputes replica head absence commutatively under out-of-order arrival, retries, recreation, and same-ms tie-breaks", async () => {
    const graphId = "tg_dddddddddddddddddddddddd";
    const md07 = "---\nid: '07'\nstatus: 'open'\n---\n\n# 07\n";
    const md08V1 = "---\nid: '08'\nstatus: 'open'\n---\n\n# 08 v1\n";
    const md08V3 = "---\nid: '08'\nstatus: 'in_progress'\n---\n\n# 08 v3\n";
    const blob07 = makeBlob(md07);
    const blob08V1 = makeBlob(md08V1);
    const blob08V3 = makeBlob(md08V3);

    const writeT1 = makeFact({
      factId: "obs_300000000000000000000001",
      factType: "ticket_graph_observation",
      nodeId: "node-ooo",
      observedAt: "2026-12-20T04:00:00.000Z",
      subject: { ticketGraphId: graphId },
      payload: {
        observationId: "obs_300000000000000000000001",
        operation: "status",
        replica: { copyRoot: "/wt-ooo", configPath: "star-tickets.json" },
        completeness: "partial_write",
        items: [
          {
            changeId: "tch_300000000000000000000001",
            seq: 1,
            ticketId: "08",
            filePath: "issues/08.md",
            fileState: "written",
            historyState: "recorded",
            statusAfter: "open",
            blockedByAfter: [],
            contentBlobHash: blob08V1.blobHash,
          },
        ],
      },
    });
    const syncDeleteT2 = makeFact({
      factId: "obs_300000000000000000000002",
      factType: "ticket_graph_observation",
      nodeId: "node-ooo",
      observedAt: "2026-12-20T04:01:00.000Z",
      subject: { ticketGraphId: graphId },
      payload: {
        observationId: "obs_300000000000000000000002",
        operation: "sync",
        replica: { copyRoot: "/wt-ooo", configPath: "star-tickets.json" },
        graphConfig: {
          ticketGraphId: graphId,
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        },
        completeness: "complete_manifest",
        manifestTicketIds: ["07"],
        items: [
          {
            changeId: "tch_300000000000000000000002",
            seq: 1,
            ticketId: "07",
            filePath: "issues/07.md",
            fileState: "observed",
            historyState: "recorded",
            statusAfter: "open",
            blockedByAfter: [],
            contentBlobHash: blob07.blobHash,
          },
        ],
      },
    });
    const recreateT3 = makeFact({
      factId: "obs_300000000000000000000003",
      factType: "ticket_graph_observation",
      nodeId: "node-ooo",
      observedAt: "2026-12-20T04:02:00.000Z",
      subject: { ticketGraphId: graphId },
      payload: {
        observationId: "obs_300000000000000000000003",
        operation: "status",
        replica: { copyRoot: "/wt-ooo", configPath: "star-tickets.json" },
        completeness: "partial_write",
        items: [
          {
            changeId: "tch_300000000000000000000003",
            seq: 1,
            ticketId: "08",
            filePath: "issues/08.md",
            fileState: "written",
            historyState: "recorded",
            statusBefore: "open",
            statusAfter: "in_progress",
            blockedByAfter: [],
            contentBlobHash: blob08V3.blobHash,
          },
        ],
      },
    });
    const otherReplica08 = makeFact({
      factId: "obs_300000000000000000000004",
      factType: "ticket_graph_observation",
      nodeId: "node-ooo",
      observedAt: "2026-12-20T04:00:00.000Z",
      subject: { ticketGraphId: graphId },
      payload: {
        observationId: "obs_300000000000000000000004",
        operation: "status",
        replica: { copyRoot: "/wt-peer", configPath: "star-tickets.json" },
        completeness: "partial_write",
        items: [
          {
            changeId: "tch_300000000000000000000004",
            seq: 1,
            ticketId: "08",
            filePath: "issues/08.md",
            fileState: "written",
            historyState: "recorded",
            statusAfter: "open",
            blockedByAfter: [],
            contentBlobHash: blob08V1.blobHash,
          },
        ],
      },
    });

    const ingest = async (
      hub: ReturnType<typeof createTestHub>,
      facts: readonly unknown[],
      blobs: readonly unknown[],
    ) => {
      const res = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-ooo",
          sentAt: "2026-12-20T04:05:00.000Z",
          blobs,
          facts,
        }),
      });
      assert.equal(res.status, 200);
    };
    const readHead08 = async (
      hub: ReturnType<typeof createTestHub>,
      copyRoot: string,
    ) => {
      const page = hubGraphTicketsPageResponseSchema.parse(
        await (
          await hub.app.request(
            `/api/v2/ticket-graphs/${graphId}/tickets?copyRoot=${encodeURIComponent(copyRoot)}`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          )
        ).json(),
      );
      return page.items.find((item) => item.ticketId === "08");
    };

    // Case 1: complete_manifest omitting 08 arrives BEFORE older partial_write of 08.
    // Late old write must NOT overturn the newer complete_manifest, and peer replica stays present.
    const hubLateOld = createTestHub();
    try {
      await ingest(
        hubLateOld,
        [syncDeleteT2, otherReplica08],
        [blob07, blob08V1],
      );
      await ingest(hubLateOld, [writeT1], [blob08V1]);
      // Duplicate retry of writeT1 remains idempotent.
      await ingest(hubLateOld, [writeT1], [blob08V1]);
      assert.equal(
        (await readHead08(hubLateOld, "/wt-ooo"))?.absentInLatestManifest,
        true,
      );
      assert.equal(
        (await readHead08(hubLateOld, "/wt-peer"))?.absentInLatestManifest,
        false,
      );

      // Case 2: recreating 08 and updating status at t3 > t2 clears absentInLatestManifest.
      await ingest(hubLateOld, [recreateT3], [blob08V3]);
      const headAfterRecreate = await readHead08(hubLateOld, "/wt-ooo");
      assert.equal(headAfterRecreate?.absentInLatestManifest, false);
      assert.equal(headAfterRecreate?.status, "in_progress");

      // Replaying old syncDeleteT2 after recreation must NOT flip 08 back to absent.
      await ingest(hubLateOld, [syncDeleteT2], [blob07]);
      assert.equal(
        (await readHead08(hubLateOld, "/wt-ooo"))?.absentInLatestManifest,
        false,
      );
    } finally {
      hubLateOld.cleanup();
    }

    // Case 3: reverse arrival (t3 -> t2 -> t1) converges to the exact same replica head state.
    const hubReverse = createTestHub();
    try {
      await ingest(hubReverse, [recreateT3], [blob08V3]);
      await ingest(hubReverse, [syncDeleteT2], [blob07]);
      await ingest(hubReverse, [writeT1], [blob08V1]);
      const head = await readHead08(hubReverse, "/wt-ooo");
      assert.equal(head?.absentInLatestManifest, false);
      assert.equal(head?.status, "in_progress");
      assert.equal(head?.latestObservationFactId, recreateT3.factId);
    } finally {
      hubReverse.cleanup();
    }

    // Case 4: same-millisecond tie-breaking uses factId identically regardless of arrival order.
    const sameMsWriteOlder = makeFact({
      factId: "obs_300000000000000000000010",
      factType: "ticket_graph_observation",
      nodeId: "node-ooo",
      observedAt: "2026-12-20T05:00:00.000Z",
      subject: { ticketGraphId: graphId },
      payload: {
        observationId: "obs_300000000000000000000010",
        operation: "status",
        replica: { copyRoot: "/wt-tie", configPath: "star-tickets.json" },
        completeness: "partial_write",
        items: [
          {
            changeId: "tch_300000000000000000000099",
            seq: 1,
            ticketId: "08",
            filePath: "issues/08.md",
            fileState: "written",
            historyState: "recorded",
            statusAfter: "open",
            blockedByAfter: [],
            contentBlobHash: blob08V1.blobHash,
          },
        ],
      },
    });
    const sameMsManifestNewer = makeFact({
      factId: "obs_300000000000000000000020",
      factType: "ticket_graph_observation",
      nodeId: "node-ooo",
      observedAt: "2026-12-20T05:00:00.000Z",
      subject: { ticketGraphId: graphId },
      payload: {
        observationId: "obs_300000000000000000000020",
        operation: "sync",
        replica: { copyRoot: "/wt-tie", configPath: "star-tickets.json" },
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
    const hubTie = createTestHub();
    try {
      await ingest(hubTie, [sameMsManifestNewer], []);
      await ingest(hubTie, [sameMsWriteOlder], [blob08V1]);
      assert.equal(
        (await readHead08(hubTie, "/wt-tie"))?.absentInLatestManifest,
        true,
      );
    } finally {
      hubTie.cleanup();
    }
  });
});
