import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  archiveExportOutputSchema,
  computeArchiveFactContentSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  hubTicketHistoryPageResponseSchema,
  ticketExportRecordSchema,
  type ArchiveFact,
} from "@star/protocol";

import { runCli } from "../../src/main.ts";
import { startBuiltHubServer } from "../support/hub-test-harness.ts";

const INGEST_TOKEN = "tok_ingest_star_hub_texp";
const READ_TOKEN = "tok_read_star_hub_texp";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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

void describe("star-hub tickets export command", () => {
  void it("paginates ticket observations via tickets history and exports filtered archive.jsonl offline without execution records, protecting reserved names and blocking --strict gaps", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-hub-cli-texp-"));
    const hub = await startBuiltHubServer({
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    try {
      const graphId = "tg_dddddddddddddddddddddddd";
      const md07 =
        '---\nid: "07"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 07\nVersion 丙\n';
      const blob07 = makeBlob(md07);
      const blobPrompt = makeBlob("Same window execution prompt");

      const obsComplete = makeFact({
        factId: "obs_300000000000000000000001",
        factType: "ticket_graph_observation",
        nodeId: "node-x",
        observedAt: "2026-12-20T04:00:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          operation: "sync",
          replica: { copyRoot: "/wt-x", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["done"],
          },
          completeness: "complete_manifest",
          manifestTicketIds: ["07"],
          items: [
            {
              changeId: "tch_300000000000000000000001",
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
      // Backfilled later with original observedAt inside window.
      const obsGap = makeFact({
        factId: "obs_300000000000000000000002",
        factType: "ticket_graph_observation",
        nodeId: "node-x",
        observedAt: "2026-12-20T04:05:00.000Z",
        subject: { ticketGraphId: graphId },
        payload: {
          operation: "sync",
          replica: { copyRoot: "/wt-x", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphId,
            ticketsDir: "issues",
            completedStatuses: ["done"],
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
      // Adjacent execution facts at 04:02Z must NOT appear in tickets export.
      const adjSession = makeFact({
        factId: "fct_adj_ses_x",
        factType: "session_state",
        nodeId: "node-x",
        observedAt: "2026-12-20T04:02:00.000Z",
        subject: { sessionId: "ses_x" },
        payload: {
          sessionId: "ses_x",
          nodeId: "node-x",
          lifecycle: "open",
          summaryStatus: "running",
          executionTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          allowNestedDispatch: false,
          workspace: {
            mode: "inherit",
            requestedCwd: "/wt-x",
            effectiveCwd: "/wt-x",
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "hub",
          nativeContextRecoverable: true,
          turnCount: 1,
          latestTurnId: "trn_x",
          latestTurnStatus: "running",
          createdAt: "2026-12-20T04:02:00.000Z",
          updatedAt: "2026-12-20T04:02:00.000Z",
        },
      });
      const adjTurn = makeFact({
        factId: "fct_adj_trn_x",
        factType: "turn_observation",
        nodeId: "node-x",
        observedAt: "2026-12-20T04:02:00.000Z",
        subject: { sessionId: "ses_x", turnId: "trn_x" },
        payload: {
          turnId: "trn_x",
          sessionId: "ses_x",
          turnSeq: 1,
          status: "completed",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          promptBlobHash: blobPrompt.blobHash,
          replyDeliveryStatus: "no_reply_body",
          hasTranscriptGap: false,
          startedAt: "2026-12-20T04:02:00.000Z",
          endedAt: "2026-12-20T04:02:01.000Z",
        },
      });

      assert.equal(
        (
          await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${INGEST_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              nodeId: "node-x",
              sentAt: "2026-12-20T04:03:00.000Z",
              blobs: [blob07, blobPrompt],
              facts: [obsComplete, adjSession, adjTurn],
            }),
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${INGEST_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              nodeId: "node-x",
              sentAt: "2026-12-20T08:00:00.000Z",
              blobs: [],
              facts: [obsGap],
            }),
          })
        ).status,
        200,
      );

      const readEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
      };

      // Help and schema discovery
      const helpRes = await runStarHub({
        args: ["tickets", "export", "--help"],
        env: {},
        cwd: dir,
      });
      assert.equal(helpRes.exitCode, 0);
      assert.match(helpRes.stdout, /--out <dir>/u);
      assert.match(helpRes.stdout, /--strict/u);
      assert.match(helpRes.stdout, /archive\.jsonl/u);

      const schemaRes = await runStarHub({
        args: ["tickets", "export", "--schema=input"],
        env: {},
        cwd: dir,
      });
      assert.equal(schemaRes.exitCode, 0);
      assert.ok(schemaRes.stdout.includes("graph"));
      assert.ok(schemaRes.stdout.includes("strict"));

      // Paginated history by node, replica, and original observedAt window
      const p1 = await runStarHub({
        args: [
          "tickets",
          "history",
          "--node",
          "node-x",
          "--graph",
          graphId,
          "--replica",
          "/wt-x",
          "--from",
          "2026-12-20T04:00:00Z",
          "--to",
          "2026-12-20T04:10:00Z",
          "--limit",
          "1",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(p1.exitCode, 0, p1.stderr);
      const page1 = hubTicketHistoryPageResponseSchema.parse(
        (JSON.parse(p1.stdout) as { data: unknown }).data,
      );
      assert.equal(page1.items[0]?.factId, obsGap.factId);
      assert.ok(page1.nextCursor !== undefined);

      const p2 = await runStarHub({
        args: [
          "tickets",
          "history",
          "--node",
          "node-x",
          "--graph",
          graphId,
          "--replica",
          "/wt-x",
          "--from",
          "2026-12-20T04:00:00Z",
          "--to",
          "2026-12-20T04:10:00Z",
          "--limit",
          "1",
          "--cursor",
          page1.nextCursor,
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(p2.exitCode, 0, p2.stderr);
      const page2 = hubTicketHistoryPageResponseSchema.parse(
        (JSON.parse(p2.stdout) as { data: unknown }).data,
      );
      assert.equal(page2.items[0]?.factId, obsComplete.factId);

      // Verify observed snapshot items render direct status/blockedBy without "none ->"
      const histObservedText = await runStarHub({
        args: [
          "tickets",
          "history",
          "--graph",
          graphId,
          "--ticket",
          "07",
          "--include-content",
          "--output",
          "text",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(histObservedText.exitCode, 0, histObservedText.stderr);
      assert.match(
        histObservedText.stdout,
        /fileState=observed.*status=open  blockedBy=none/u,
      );
      assert.equal(histObservedText.stdout.includes("none ->"), false);
      assert.match(histObservedText.stdout, /^ {6}Content:\n {8}---$/mu);

      const obsDetailText = await runStarHub({
        args: [
          "tickets",
          "observation",
          obsComplete.factId,
          "--include-content",
          "--output",
          "text",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(obsDetailText.exitCode, 0, obsDetailText.stderr);
      assert.equal(
        obsDetailText.stdout.split("\n")[0],
        `TicketObservation: ${obsComplete.factId}`,
      );
      assert.match(
        obsDetailText.stdout,
        /fileState=observed.*status=open  blockedBy=none/u,
      );
      assert.equal(obsDetailText.stdout.includes("none ->"), false);
      assert.match(obsDetailText.stdout, /^ {4}Content:\n {6}---$/mu);

      // Non-strict export including backfilled gap + unrelated sibling preserved
      const exportDir = path.join(dir, "exp-all");
      mkdirSync(exportDir, { recursive: true });
      writeFileSync(path.join(exportDir, "unrelated.txt"), "keep", "utf8");
      const expRes = await runStarHub({
        args: [
          "tickets",
          "export",
          "--out",
          exportDir,
          "--node",
          "node-x",
          "--graph",
          graphId,
          "--from",
          "2026-12-20T04:00:00Z",
          "--to",
          "2026-12-20T04:10:00Z",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(expRes.exitCode, 0, expRes.stderr);
      const expData = archiveExportOutputSchema.parse(
        (JSON.parse(expRes.stdout) as { data: unknown }).data,
      );
      assert.equal(expData.exportKind, "ticket_window");
      assert.equal(expData.recordsCount, 3);
      assert.equal(expData.gapsCount, 1);
      assert.equal(expData.complete, false);
      assert.equal(
        readFileSync(path.join(exportDir, "unrelated.txt"), "utf8"),
        "keep",
      );
      const lines = readFileSync(path.join(exportDir, "archive.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => ticketExportRecordSchema.parse(JSON.parse(line)));
      assert.deepStrictEqual(
        lines.map((r) => r.recordType),
        [
          "ticket_graph_observation",
          "ticket_change",
          "ticket_graph_observation",
        ],
      );
      assert.equal(lines[1]?.recordType, "ticket_change");
      assert.equal(lines[1]?.markdownText, md07);

      // Text output on clean sub-window succeeds
      const textOutDir = path.join(dir, "exp-text");
      const textRes = await runStarHub({
        args: [
          "tickets",
          "export",
          "--out",
          textOutDir,
          "--node",
          "node-x",
          "--from",
          "2026-12-20T04:00:00Z",
          "--to",
          "2026-12-20T04:03:00Z",
          "--strict",
          "--output",
          "text",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(textRes.exitCode, 0, textRes.stderr);
      assert.match(textRes.stdout, /Export completed: kind=ticket_window/u);
      assert.match(textRes.stdout, /archive\.jsonl/u);

      // --strict rejects incomplete_gap observation without creating output directory
      const strictFailDir = path.join(dir, "exp-strict-fail");
      const strictFailRes = await runStarHub({
        args: [
          "tickets",
          "export",
          "--out",
          strictFailDir,
          "--node",
          "node-x",
          "--from",
          "2026-12-20T04:00:00Z",
          "--to",
          "2026-12-20T04:10:00Z",
          "--strict",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(strictFailRes.exitCode, 1);
      assert.match(strictFailRes.stderr, /EXPORT_INCOMPLETE/u);
      assert.equal(existsSync(strictFailDir), false);

      // Empty window writes 0-byte archive.jsonl, re-export fails with EXPORT_DESTINATION_EXISTS
      const emptyDir = path.join(dir, "exp-empty");
      const emptyRes = await runStarHub({
        args: [
          "tickets",
          "export",
          "--out",
          emptyDir,
          "--from",
          "2027-01-01T00:00:00Z",
          "--to",
          "2027-01-02T00:00:00Z",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(emptyRes.exitCode, 0, emptyRes.stderr);
      assert.equal(
        readFileSync(path.join(emptyDir, "archive.jsonl"), "utf8"),
        "",
      );
      const overwriteRes = await runStarHub({
        args: [
          "tickets",
          "export",
          "--out",
          emptyDir,
          "--from",
          "2027-01-01T00:00:00Z",
          "--to",
          "2027-01-02T00:00:00Z",
        ],
        env: readEnv,
        cwd: dir,
      });
      assert.equal(overwriteRes.exitCode, 1);
      assert.match(overwriteRes.stderr, /EXPORT_DESTINATION_EXISTS/u);

      // Reserved names transcript.jsonl and attachments block tickets export too
      for (const reserved of ["transcript.jsonl", "attachments"]) {
        const resDir = path.join(dir, `exp-blocked-${reserved}`);
        mkdirSync(resDir, { recursive: true });
        writeFileSync(path.join(resDir, "keep.txt"), "ok", "utf8");
        if (reserved === "attachments") {
          mkdirSync(path.join(resDir, reserved));
        } else {
          writeFileSync(path.join(resDir, reserved), "old", "utf8");
        }
        const blockedRes = await runStarHub({
          args: ["tickets", "export", "--out", resDir],
          env: readEnv,
          cwd: dir,
        });
        assert.equal(blockedRes.exitCode, 1);
        assert.match(blockedRes.stderr, /EXPORT_DESTINATION_EXISTS/u);
        assert.equal(readFileSync(path.join(resDir, "keep.txt"), "utf8"), "ok");
      }

      // Managed guard rejects tickets export
      const managedRes = await runStarHub({
        args: ["tickets", "export", "--out", path.join(dir, "exp-managed")],
        env: { ...readEnv, STAR_MANAGED: "1" },
        cwd: dir,
      });
      assert.equal(managedRes.exitCode, 1);
      assert.match(managedRes.stderr, /MANAGED_RECURSION_FORBIDDEN/u);

      // Protocol mismatch rejects stream before creating output directory
      const legacyServer = await listenNodeServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: "1",
        });
        res.end("");
      });
      try {
        const protoDir = path.join(dir, "exp-proto");
        const protoRes = await runStarHub({
          args: ["tickets", "export", "--out", protoDir],
          env: {
            STAR_HUB_READ_URL: legacyServer.url,
            STAR_HUB_READ_TOKEN: READ_TOKEN,
          },
          cwd: dir,
        });
        assert.equal(protoRes.exitCode, 1);
        assert.match(protoRes.stderr, /PROTOCOL_INCOMPATIBLE/u);
        assert.equal(existsSync(protoDir), false);
      } finally {
        await legacyServer.close();
      }
    } finally {
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
