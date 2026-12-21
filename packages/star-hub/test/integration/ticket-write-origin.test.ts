import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  archiveFactSchema,
  computeArchiveFactContentSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubTicketHistoryPageResponseSchema,
  type ArchiveFact,
} from "@star/protocol";

import { runCli } from "../../src/main.ts";
import { startBuiltHubServer } from "../support/hub-test-harness.ts";

const INGEST_TOKEN = "tok_ingest_star_hub_write_origin";
const READ_TOKEN = "tok_read_star_hub_write_origin";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makeFact(input: Omit<ArchiveFact, "contentSha256">): ArchiveFact {
  const parsed = archiveFactSchema.parse({
    ...input,
    contentSha256: "0".repeat(64),
  });
  return {
    ...parsed,
    contentSha256: computeArchiveFactContentSha256({
      factId: parsed.factId,
      factType: parsed.factType,
      nodeId: parsed.nodeId,
      observedAt: parsed.observedAt,
      subject: parsed.subject,
      payload: parsed.payload,
    }),
  };
}

async function runStarHub(options: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli({
    argv: ["node", "star-hub", ...options.args],
    cwd: options.cwd,
    env: options.env,
    identity: { commandName: "star-hub", version: "0.0.0-test" },
    write: ({ destination, chunk }) => {
      if (destination === "stdout") {
        stdout += chunk;
      } else {
        stderr += chunk;
      }
      return Promise.resolve();
    },
  });
  return { exitCode, stdout, stderr };
}

function listenNodeServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr !== null && typeof addr !== "string");
      resolve({
        url: `http://127.0.0.1:${String(addr.port)}`,
        close: () =>
          new Promise<void>((res) => {
            server.closeAllConnections();
            server.close(() => res());
          }),
      });
    });
  });
}

void describe("star-hub tickets history origin reverse lookup CLI", () => {
  void it("filters by --turn/--session without requiring --graph, supports pagination/--include-content/text output/InspectMore, rejects managed callers, and enforces protocol header", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-hub-cli-origin-"));
    const hub = await startBuiltHubServer({
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    try {
      const graphId = "tg_bbbbbbbbbbbbbbbbbbbbbbbb";
      const sessionId = "ses_writer_23";
      const turnId = "trn_writer_23";
      const md07 =
        '---\nid: "07"\nstatus: "in_progress"\nblocked_by: []\n---\n\n# Ticket 07 body\n';
      const md08 =
        '---\nid: "08"\nstatus: "open"\nblocked_by: ["07"]\n---\n\n# Ticket 08 body\n';
      const b07 = Buffer.from(md07, "utf8");
      const b08 = Buffer.from(md08, "utf8");

      const facts = [
        makeFact({
          factId: "fct_232300000000000000000001",
          factType: "session_state",
          nodeId: "node_origin",
          observedAt: "2026-12-20T03:00:00.000Z",
          subject: { sessionId },
          payload: {
            sessionId,
            nodeId: "node_origin",
            lifecycle: "open",
            summaryStatus: "running",
            executionTarget: { harness: "mcode", model: "acme/m" },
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
            archiveHubUrl: hub.baseUrl,
            nativeContextRecoverable: true,
            turnCount: 1,
            createdAt: "2026-12-20T03:00:00.000Z",
            updatedAt: "2026-12-20T03:02:00.000Z",
          },
        }),
        makeFact({
          factId: "fct_232300000000000000000002",
          factType: "turn_observation",
          nodeId: "node_origin",
          observedAt: "2026-12-20T03:02:00.000Z",
          subject: { sessionId, turnId },
          payload: {
            turnId,
            sessionId,
            turnSeq: 1,
            status: "completed",
            requestedTarget: { harness: "mcode", model: "acme/m" },
            effortSelection: "harness_default",
            replyDeliveryStatus: "no_reply_body",
            hasTranscriptGap: false,
            startedAt: "2026-12-20T03:00:10.000Z",
            endedAt: "2026-12-20T03:02:00.000Z",
          },
        }),
        makeFact({
          factId: "obs_232300000000000000000001",
          factType: "ticket_graph_observation",
          nodeId: "node_origin",
          observedAt: "2026-12-20T03:01:00.000Z",
          subject: { ticketGraphId: graphId },
          payload: {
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
                changeId: "tch_232300000000000000000001",
                seq: 1,
                ticketId: "07",
                filePath: "issues/07.md",
                fileState: "written",
                historyState: "recorded",
                statusBefore: "open",
                statusAfter: "in_progress",
                blockedByBefore: [],
                blockedByAfter: [],
                contentBlobHash: sha256Hex(md07),
              },
            ],
            ticketChangeOrigin: { sessionId, turnId },
          },
        }),
        makeFact({
          factId: "obs_232300000000000000000002",
          factType: "ticket_graph_observation",
          nodeId: "node_origin",
          observedAt: "2026-12-20T03:01:30.000Z",
          subject: { ticketGraphId: graphId },
          payload: {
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
                changeId: "tch_232300000000000000000002",
                seq: 1,
                ticketId: "08",
                filePath: "issues/08.md",
                fileState: "written",
                historyState: "recorded",
                statusAfter: "open",
                blockedByAfter: ["07"],
                contentBlobHash: sha256Hex(md08),
              },
            ],
            ticketChangeOrigin: { sessionId, turnId },
          },
        }),
      ];

      const ingestRes = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node_origin",
          sentAt: "2026-12-20T03:02:05.000Z",
          blobs: [
            {
              blobHash: sha256Hex(md07),
              byteLength: b07.byteLength,
              encoding: "base64",
              contentBase64: b07.toString("base64"),
            },
            {
              blobHash: sha256Hex(md08),
              byteLength: b08.byteLength,
              encoding: "base64",
              contentBase64: b08.toString("base64"),
            },
          ],
          facts,
        }),
      });
      assert.equal(ingestRes.status, 200);

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
      };

      // Turn origin filtering without --graph + pagination + --include-content.
      const p1 = await runStarHub({
        args: [
          "tickets",
          "history",
          "--turn",
          turnId,
          "--limit",
          "1",
          "--include-content",
        ],
        env,
        cwd: dir,
      });
      assert.equal(p1.exitCode, 0, p1.stderr);
      const p1Env = JSON.parse(p1.stdout) as { readonly data: unknown };
      const p1Data = hubTicketHistoryPageResponseSchema.parse(p1Env.data);
      assert.equal(p1Data.totalCount, 2);
      assert.equal(p1Data.items[0]?.items[0]?.ticketId, "08");
      assert.equal(p1Data.items[0]?.items[0]?.content, md08);
      assert.ok(p1Data.nextCursor !== undefined);

      const p2Text = await runStarHub({
        args: [
          "tickets",
          "history",
          "--turn",
          turnId,
          "--limit",
          "1",
          "--cursor",
          p1Data.nextCursor,
          "--output",
          "text",
        ],
        env,
        cwd: dir,
      });
      assert.equal(p2Text.exitCode, 0, p2Text.stderr);
      assert.match(p2Text.stdout, /07\s+tch_/u);
      assert.match(
        p2Text.stdout,
        new RegExp(`ticketChangeOrigin=${sessionId}/${turnId}`, "u"),
      );

      const p1Text = await runStarHub({
        args: [
          "tickets",
          "history",
          "--session",
          sessionId,
          "--limit",
          "1",
          "--output",
          "text",
        ],
        env,
        cwd: dir,
      });
      assert.equal(p1Text.exitCode, 0, p1Text.stderr);
      assert.match(p1Text.stdout, /TicketHistory:/u);
      assert.match(p1Text.stdout, /NextCursor:/u);

      // Forward & overview presenters show ticketChangeOrigin and InspectMore hints.
      const histText = await runStarHub({
        args: [
          "tickets",
          "history",
          "--graph",
          graphId,
          "--ticket",
          "07",
          "--output",
          "text",
        ],
        env,
        cwd: dir,
      });
      assert.equal(histText.exitCode, 0, histText.stderr);
      assert.match(
        histText.stdout,
        new RegExp(`ticketChangeOrigin=${sessionId}/${turnId}`, "u"),
      );

      const obsDetailText = await runStarHub({
        args: [
          "tickets",
          "observation",
          "obs_232300000000000000000001",
          "--output",
          "text",
        ],
        env,
        cwd: dir,
      });
      assert.equal(obsDetailText.exitCode, 0, obsDetailText.stderr);
      assert.equal(
        obsDetailText.stdout.split("\n")[0],
        "TicketObservation: obs_232300000000000000000001",
      );
      assert.match(
        obsDetailText.stdout,
        new RegExp(
          `TicketChangeOrigin: session=${sessionId} turn=${turnId}`,
          "u",
        ),
      );
      assert.match(
        obsDetailText.stdout,
        new RegExp(`star-hub tickets history --turn ${turnId}`, "u"),
      );

      const turnText = await runStarHub({
        args: ["turn", turnId, "--output", "text"],
        env,
        cwd: dir,
      });
      assert.equal(turnText.exitCode, 0, turnText.stderr);
      assert.match(
        turnText.stdout,
        new RegExp(`star-hub tickets history --turn ${turnId}`, "u"),
      );

      const sesText = await runStarHub({
        args: ["session", sessionId, "--output", "text"],
        env,
        cwd: dir,
      });
      assert.equal(sesText.exitCode, 0, sesText.stderr);
      assert.match(
        sesText.stdout,
        new RegExp(`star-hub tickets history --session ${sessionId}`, "u"),
      );

      // Unmatched turn returns exit 0 with empty items.
      const missingRes = await runStarHub({
        args: ["tickets", "history", "--turn", "trn_does_not_exist"],
        env,
        cwd: dir,
      });
      assert.equal(missingRes.exitCode, 0, missingRes.stderr);
      const missingData = hubTicketHistoryPageResponseSchema.parse(
        (JSON.parse(missingRes.stdout) as { readonly data: unknown }).data,
      );
      assert.equal(missingData.totalCount, 0);
      assert.deepStrictEqual(missingData.items, []);

      // Help and schema checks.
      const helpRes = await runStarHub({
        args: ["tickets", "history", "--help"],
        env: {},
        cwd: dir,
      });
      assert.equal(helpRes.exitCode, 0, helpRes.stderr);
      assert.match(helpRes.stdout, /--include-content/u);
      assert.match(helpRes.stdout, /--turn/u);
      assert.match(helpRes.stdout, /--session/u);
      assert.match(helpRes.stdout, /tickets observation/u);

      const schemaRes = await runStarHub({
        args: ["tickets", "history", "--schema"],
        env: {},
        cwd: dir,
      });
      assert.equal(schemaRes.exitCode, 0, schemaRes.stderr);
      const schemaDoc = JSON.parse(schemaRes.stdout) as {
        readonly command: string;
        readonly name: string;
      };
      assert.equal(schemaDoc.command, "ticketsHistory");
      assert.equal(schemaDoc.name, "history");

      // Managed callers remain forbidden before any network request.
      let managedHit = false;
      const trapServer = await listenNodeServer((_req, res) => {
        managedHit = true;
        res.writeHead(200, {
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        });
        res.end("{}");
      });
      try {
        const managedRes = await runStarHub({
          args: ["tickets", "history", "--turn", turnId],
          env: {
            STAR_MANAGED: "1",
            STAR_HUB_READ_URL: trapServer.url,
            STAR_HUB_READ_TOKEN: READ_TOKEN,
          },
          cwd: dir,
        });
        assert.equal(managedRes.exitCode, 1);
        assert.equal(managedHit, false);
        const managedErr = JSON.parse(managedRes.stderr) as {
          readonly variant: string;
        };
        assert.equal(managedErr.variant, "managedForbidden");
      } finally {
        await trapServer.close();
      }

      // Missing protocol header fails with PROTOCOL_INCOMPATIBLE.
      const legacyServer = await listenNodeServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            items: [],
            totalCount: 0,
          }),
        );
      });
      try {
        const compatRes = await runStarHub({
          args: ["tickets", "history", "--turn", turnId],
          env: {
            STAR_HUB_READ_URL: legacyServer.url,
            STAR_HUB_READ_TOKEN: READ_TOKEN,
          },
          cwd: dir,
        });
        assert.equal(compatRes.exitCode, 1);
        const compatJson = JSON.parse(compatRes.stderr) as {
          readonly data: { readonly code: string };
        };
        assert.equal(compatJson.data.code, "PROTOCOL_INCOMPATIBLE");
      } finally {
        await legacyServer.close();
      }
    } finally {
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
