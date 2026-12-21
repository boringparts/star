import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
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
  hubTicketObservationDetailResponseSchema,
} from "@star/protocol";

import { runCli } from "../../src/main.ts";
import { startBuiltHubServer } from "../support/hub-test-harness.ts";

const INGEST_TOKEN = "tok_ingest_star_hub_tickets";
const READ_TOKEN = "tok_read_star_hub_tickets";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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

void describe("star-hub tickets read-only commands", () => {
  void it("queries graphs, list, history, observations, and observation with pagination, --include-content, text output, help, schema, managed guard, and protocol verification", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-hub-cli-tickets-"));
    const hub = await startBuiltHubServer({
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    try {
      const graphId = "tg_aaaaaaaaaaaaaaaaaaaaaaaa";
      const md1 =
        '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 01\nhttps://example.invalid/ref\n';
      const md2 =
        '---\nid: "01"\nstatus: "resolved"\nblocked_by: []\n---\n\n# Ticket 01 done\nhttps://example.invalid/ref\n';
      const b1 = Buffer.from(md1, "utf8");
      const b2 = Buffer.from(md2, "utf8");

      const f1Input = {
        factId: "obs_111111111111111111111111",
        factType: "ticket_graph_observation" as const,
        nodeId: "node_reader",
        observedAt: "2026-12-20T03:00:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          operation: "deps" as const,
          replica: { copyRoot: "/repo-x", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write" as const,
          items: [
            {
              changeId: "tch_111111111111111111111111",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written" as const,
              historyState: "recorded" as const,
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: sha256Hex(md1),
            },
          ],
        },
      };
      const f2Input = {
        factId: "obs_222222222222222222222222",
        factType: "ticket_graph_observation" as const,
        nodeId: "node_reader",
        observedAt: "2026-12-20T03:01:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          operation: "status" as const,
          replica: { copyRoot: "/repo-x", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          },
          completeness: "partial_write" as const,
          items: [
            {
              changeId: "tch_222222222222222222222222",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written" as const,
              historyState: "recorded" as const,
              statusBefore: "open",
              statusAfter: "resolved",
              blockedByBefore: [],
              blockedByAfter: [],
              contentBlobHash: sha256Hex(md2),
            },
          ],
        },
      };

      const ingestRes = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node_reader",
          sentAt: "2026-12-20T03:01:05.000Z",
          blobs: [
            {
              blobHash: sha256Hex(md1),
              byteLength: b1.byteLength,
              encoding: "base64",
              contentBase64: b1.toString("base64"),
            },
            {
              blobHash: sha256Hex(md2),
              byteLength: b2.byteLength,
              encoding: "base64",
              contentBase64: b2.toString("base64"),
            },
          ],
          facts: [
            {
              ...f1Input,
              contentSha256: computeArchiveFactContentSha256(f1Input),
            },
            {
              ...f2Input,
              contentSha256: computeArchiveFactContentSha256(f2Input),
            },
          ],
        }),
      });
      assert.equal(ingestRes.status, 200);

      const readEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
      };

      // Help and schema discovery
      const helpRes = await runStarHub({
        args: ["tickets", "--help"],
        env: {},
        cwd: dir,
      });
      assert.equal(helpRes.exitCode, 0);
      assert.match(helpRes.stdout, /graphs/u);
      assert.match(helpRes.stdout, /observation/u);

      const schemaRes = await runStarHub({
        args: ["tickets", "observation", "--schema"],
        env: {},
        cwd: dir,
      });
      assert.equal(schemaRes.exitCode, 0);
      assert.ok(schemaRes.stdout.includes("includeContent"));

      // Managed guard rejects star-hub tickets before option parsing
      const managedRes = await runStarHub({
        args: ["tickets", "graphs"],
        env: { ...readEnv, STAR_MANAGED: "1" },
        cwd: dir,
      });
      assert.equal(managedRes.exitCode, 1);
      assert.match(managedRes.stderr, /MANAGED_RECURSION_FORBIDDEN/u);

      // graphs
      const graphsRes = await runStarHub({
        args: ["tickets", "graphs"],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(graphsRes.exitCode, 0);
      const graphs = hubTicketGraphsPageResponseSchema.parse(
        (JSON.parse(graphsRes.stdout) as { data: unknown }).data,
      );
      assert.equal(graphs.items[0]?.ticketGraphId, graphId);

      // list
      const listRes = await runStarHub({
        args: ["tickets", "list", graphId],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(listRes.exitCode, 0);
      const list = hubGraphTicketsPageResponseSchema.parse(
        (JSON.parse(listRes.stdout) as { data: unknown }).data,
      );
      assert.equal(list.items[0]?.ticketId, "01");
      assert.equal(list.items[0]?.status, "resolved");

      const histHelpRes = await runStarHub({
        args: ["tickets", "history", "--help"],
        env: {},
        cwd: dir,
      });
      assert.equal(histHelpRes.exitCode, 0);
      assert.match(histHelpRes.stdout, /descending/iu);
      assert.match(histHelpRes.stdout, /newest observation first/iu);

      // history paginated with --include-content (descending: newest first)
      const histP1Res = await runStarHub({
        args: [
          "tickets",
          "history",
          "--graph",
          graphId,
          "--ticket",
          "01",
          "--include-content",
          "--limit",
          "1",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(histP1Res.exitCode, 0);
      const histP1 = hubTicketHistoryPageResponseSchema.parse(
        (JSON.parse(histP1Res.stdout) as { data: unknown }).data,
      );
      assert.equal(histP1.items[0]?.items[0]?.content, md2);
      assert.ok(histP1.nextCursor !== undefined);

      const histP2Res = await runStarHub({
        args: [
          "tickets",
          "history",
          "--graph",
          graphId,
          "--ticket",
          "01",
          "--include-content",
          "--limit",
          "1",
          "--cursor",
          histP1.nextCursor,
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(histP2Res.exitCode, 0);
      const histP2 = hubTicketHistoryPageResponseSchema.parse(
        (JSON.parse(histP2Res.stdout) as { data: unknown }).data,
      );
      assert.equal(histP2.items[0]?.items[0]?.content, md1);

      // history text output (without --ticket) lists observations with Content: block formatting
      const obsTextRes = await runStarHub({
        args: [
          "tickets",
          "history",
          "--graph",
          graphId,
          "--include-content",
          "--output",
          "text",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(obsTextRes.exitCode, 0);
      assert.match(obsTextRes.stdout, /TicketHistory:/u);
      assert.match(obsTextRes.stdout, /obs_111111111111111111111111/u);
      assert.match(obsTextRes.stdout, /^ {6}Content:\n {8}---$/mu);
      assert.match(
        obsTextRes.stdout,
        /InspectMore: star-hub tickets observation obs_111111111111111111111111/u,
      );
      assert.ok(
        obsTextRes.stdout.indexOf("obs_222222222222222222222222") <
          obsTextRes.stdout.indexOf("obs_111111111111111111111111"),
      );

      // history filtered by --operation
      const obsRes = await runStarHub({
        args: [
          "tickets",
          "history",
          "--graph",
          graphId,
          "--operation",
          "status",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(obsRes.exitCode, 0);
      const obsPage = hubTicketHistoryPageResponseSchema.parse(
        (JSON.parse(obsRes.stdout) as { data: unknown }).data,
      );
      assert.equal(obsPage.items.length, 1);

      // Removed commands exit 2 (usage error).
      assert.equal(
        (
          await runStarHub({
            args: ["tickets", "observations"],
            env: readEnv,
            cwd: dir,
          })
        ).exitCode,
        2,
      );
      assert.equal(
        (
          await runStarHub({
            args: ["ticket-changes", "trn_1"],
            env: readEnv,
            cwd: dir,
          })
        ).exitCode,
        2,
      );

      // observation detail
      const detailRes = await runStarHub({
        args: ["tickets", "observation", f1Input.factId, "--include-content"],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(detailRes.exitCode, 0);
      const detail = hubTicketObservationDetailResponseSchema.parse(
        (JSON.parse(detailRes.stdout) as { data: unknown }).data,
      );
      assert.equal(detail.items[0]?.content, md1);

      // Protocol mismatch guard on ticket endpoints
      const legacyServer = await listenNodeServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: "1",
        });
        res.end(JSON.stringify({ items: [], totalCount: 0 }));
      });
      try {
        const compatFail = await runStarHub({
          args: ["tickets", "graphs"],
          env: {
            STAR_HUB_READ_URL: legacyServer.url,
            STAR_HUB_READ_TOKEN: READ_TOKEN,
          },
          cwd: dir,
        });
        assert.equal(compatFail.exitCode, 1);
        assert.match(compatFail.stderr, /PROTOCOL_INCOMPATIBLE/u);
      } finally {
        await legacyServer.close();
      }
      assert.equal(HUB_ARCHIVE_PROTOCOL_VERSION, "3");
    } finally {
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
