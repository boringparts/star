import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  archiveExportOutputSchema,
  archiveExportRecordSchema,
  buildSafeAttachmentExportPath,
  computeArchiveFactContentSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExecutionEventsPageResponseSchema,
  type AgentSession,
  type ArchiveFact,
  type QuotaSnapshot,
  type UsageLedgerEntry,
} from "@star/protocol";

import { runCli } from "../../src/main.ts";
import {
  startBuiltHubServer,
  startExternalTrapServer,
} from "../support/hub-test-harness.ts";

const INGEST_TOKEN = "tok_ingest_star_hub_tg_exp";
const READ_TOKEN = "tok_read_star_hub_tg_exp";
const HUB_URL_PLACEHOLDER = "http://127.0.0.1:4393";

function sha256Hex(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeBlob(content: Uint8Array | string) {
  const bytes = Buffer.isBuffer(content)
    ? content
    : typeof content === "string"
      ? Buffer.from(content, "utf8")
      : Buffer.from(content);
  return {
    blobHash: sha256Hex(bytes),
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

function parseEnvelopeData<T>(stdout: string): T {
  const parsed = JSON.parse(stdout) as {
    readonly schemaVersion: string;
    readonly kind: string;
    readonly data: T;
  };
  assert.equal(parsed.schemaVersion, "3");
  assert.equal(parsed.kind, "data");
  return parsed.data;
}

function parseEnvelopeFailure(stderr: string): {
  readonly variant: string;
  readonly code: string;
  readonly message: string;
  readonly statusCode?: number;
} {
  const parsed = JSON.parse(stderr) as {
    readonly schemaVersion: string;
    readonly kind: string;
    readonly variant: string;
    readonly data: {
      readonly code: string;
      readonly message: string;
      readonly statusCode?: number;
    };
  };
  assert.equal(parsed.schemaVersion, "3");
  assert.equal(parsed.kind, "failure");
  return { variant: parsed.variant, ...parsed.data };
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

void describe("star-hub tickets export --include-write-turns command", () => {
  void it("exports a ticket graph with deduplicated write-turn evidence and inline attachments, enforces unified scope preflight, removes export-graph, guards missing write turns/interrupted streams, protects reserved names, and validates protocol headers", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-hub-cli-tg-exp-"));
    const trap = await startExternalTrapServer();
    const hub = await startBuiltHubServer({
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });
    let hubStopped = false;
    t.after(async () => {
      if (!hubStopped) {
        await hub.stop();
      }
      await trap.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const graphMain = "tg_eeeeeeeeeeeeeeeeeeeeeeee";
    const graphMissingTurn = "tg_ffffffffffffffffffffffff";
    const t0 = "2026-12-20T06:00:00.000Z";
    const t1 = "2026-12-20T06:01:00.000Z";
    const t2 = "2026-12-20T06:02:00.000Z";

    const mdTicket = (id: string) =>
      `---\nid: "${id}"\nstatus: "open"\n---\n\n# Ticket ${id}\n`;
    const b01 = makeBlob(mdTicket("01"));
    const b02 = makeBlob(mdTicket("02"));
    const b03 = makeBlob(mdTicket("03"));
    const b04 = makeBlob(mdTicket("04"));
    const bSame = makeBlob("identical line");
    const attBytes = Buffer.from("star-hub-graph-export-attachment", "utf8");
    const attBlob = makeBlob(attBytes);
    const attRelPath = buildSafeAttachmentExportPath("att_tg_cli_1", "log.txt");

    const sesWriter: AgentSession = {
      sessionId: "ses_tg_cli_w",
      nodeId: "node-g",
      lifecycle: "open",
      summaryStatus: "idle",
      executionTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      workspace: {
        mode: "inherit",
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      },
      archiveMode: "hub",
      archiveHubUrl: HUB_URL_PLACEHOLDER,
      allowNestedDispatch: false,
      nativeContextRecoverable: true,
      turnCount: 2,
      latestTurnId: "trn_tg_cli_ro",
      latestTurnStatus: "completed",
      createdAt: t0,
      updatedAt: t2,
    };
    const quota: QuotaSnapshot = {
      snapshotId: "qsn_tg_cli_1",
      nodeId: "node-g",
      harness: "codex",
      observedAt: t0,
      windows: [],
    };
    const ledger: UsageLedgerEntry = {
      ledgerId: "led_tg_cli_1",
      nodeId: "node-g",
      sessionId: sesWriter.sessionId,
      turnId: "trn_tg_cli_w",
      harness: "codex",
      observedAt: t1,
      tokens: { inputTokens: 88, outputTokens: 0 },
    };

    const facts: ArchiveFact[] = [
      makeFact({
        factId: "fct_tg_cli_q1",
        factType: "quota_snapshot",
        nodeId: "node-g",
        observedAt: t0,
        subject: { snapshotId: quota.snapshotId, harness: "codex" },
        payload: quota,
      }),
      makeFact({
        factId: "fct_tg_cli_s1",
        factType: "session_state",
        nodeId: "node-g",
        observedAt: t0,
        subject: { sessionId: sesWriter.sessionId },
        payload: sesWriter,
      }),
      makeFact({
        factId: "fct_tg_cli_t_run",
        factType: "turn_observation",
        nodeId: "node-g",
        observedAt: t0,
        subject: { sessionId: sesWriter.sessionId, turnId: "trn_tg_cli_w" },
        payload: {
          turnId: "trn_tg_cli_w",
          sessionId: sesWriter.sessionId,
          turnSeq: 1,
          status: "running",
          daemonVersion: "0.3.0",
          replyDeliveryStatus: "pending",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t0,
        },
      }),
      makeFact({
        factId: "fct_tg_cli_t_done",
        factType: "turn_observation",
        nodeId: "node-g",
        observedAt: t1,
        subject: { sessionId: sesWriter.sessionId, turnId: "trn_tg_cli_w" },
        payload: {
          turnId: "trn_tg_cli_w",
          sessionId: sesWriter.sessionId,
          turnSeq: 1,
          status: "completed",
          daemonVersion: "0.3.0",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t0,
          endedAt: t1,
        },
      }),
      makeFact({
        factId: "fct_tg_cli_t_ro",
        factType: "turn_observation",
        nodeId: "node-g",
        observedAt: t2,
        subject: { sessionId: sesWriter.sessionId, turnId: "trn_tg_cli_ro" },
        payload: {
          turnId: "trn_tg_cli_ro",
          sessionId: sesWriter.sessionId,
          turnSeq: 2,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t2,
          endedAt: t2,
        },
      }),
      makeFact({
        factId: "fct_tg_cli_att",
        factType: "attachment",
        nodeId: "node-g",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          attachmentId: "att_tg_cli_1",
        },
        payload: {
          attachmentId: "att_tg_cli_1",
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          delivery: "inline_bytes",
          blobHash: attBlob.blobHash,
          mediaType: "text/plain",
          originalName: "log.txt",
          byteLength: attBytes.byteLength,
          sha256: attBlob.blobHash,
        },
      }),
      makeFact({
        factId: "fct_tg_cli_tx1",
        factType: "transcript_entry",
        nodeId: "node-g",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          entryId: "ent_tg_cli_1",
        },
        payload: {
          entryId: "ent_tg_cli_1",
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          sequence: 1,
          observedAt: t1,
          source: "harness",
          kind: "assistant_message",
          role: "final",
          contentBlobHash: bSame.blobHash,
          byteLength: bSame.byteLength,
          completeness: "complete",
        },
      }),
      makeFact({
        factId: "fct_tg_cli_tx2",
        factType: "transcript_entry",
        nodeId: "node-g",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          entryId: "ent_tg_cli_2",
        },
        payload: {
          entryId: "ent_tg_cli_2",
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          sequence: 2,
          observedAt: t1,
          source: "harness",
          kind: "assistant_message",
          role: "final",
          contentBlobHash: bSame.blobHash,
          byteLength: bSame.byteLength,
          completeness: "complete",
        },
      }),
      makeFact({
        factId: "fct_tg_cli_tx_att",
        factType: "transcript_entry",
        nodeId: "node-g",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          entryId: "ent_tg_cli_att",
        },
        payload: {
          entryId: "ent_tg_cli_att",
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          sequence: 3,
          observedAt: t1,
          source: "harness",
          kind: "attachment",
          role: "standalone",
          byteLength: attBytes.byteLength,
          completeness: "complete",
          attachment: {
            attachmentId: "att_tg_cli_1",
            delivery: "inline_bytes",
            mediaType: "text/plain",
            originalName: "log.txt",
            byteLength: attBytes.byteLength,
            sha256: attBlob.blobHash,
          },
        },
      }),
      makeFact({
        factId: "fct_tg_cli_tx_ext",
        factType: "transcript_entry",
        nodeId: "node-g",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          entryId: "ent_tg_cli_ext",
        },
        payload: {
          entryId: "ent_tg_cli_ext",
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          sequence: 4,
          observedAt: t1,
          source: "harness",
          kind: "attachment",
          role: "standalone",
          byteLength: 0,
          completeness: "complete",
          attachment: {
            attachmentId: "att_tg_cli_ext",
            delivery: "external_reference",
            externalUri: `${trap.url}/never-fetch`,
          },
        },
      }),
      makeFact({
        factId: "fct_tg_cli_led",
        factType: "usage_ledger",
        nodeId: "node-g",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_tg_cli_w",
          ledgerId: ledger.ledgerId,
        },
        payload: { ...ledger, quotaSnapshotId: quota.snapshotId },
      }),
      makeFact({
        factId: "obs_tg_cli_main",
        factType: "ticket_graph_observation",
        nodeId: "node-g",
        observedAt: t1,
        subject: { ticketGraphId: graphMain },
        payload: {
          operation: "status",
          replica: { copyRoot: "/wt-g", configPath: "star-tickets.json" },
          completeness: "partial_write",
          ticketChangeOrigin: {
            sessionId: sesWriter.sessionId,
            turnId: "trn_tg_cli_w",
          },
          items: [
            {
              changeId: "tch_tg_cli_01",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: b01.blobHash,
            },
            {
              changeId: "tch_tg_cli_02",
              seq: 2,
              ticketId: "02",
              filePath: "issues/02.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: b02.blobHash,
            },
            {
              changeId: "tch_tg_cli_03",
              seq: 3,
              ticketId: "03",
              filePath: "issues/03.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: b03.blobHash,
            },
            {
              changeId: "tch_tg_cli_04",
              seq: 4,
              ticketId: "04",
              filePath: "issues/04.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: b04.blobHash,
            },
          ],
        },
      }),
      makeFact({
        factId: "obs_tg_cli_missing_turn",
        factType: "ticket_graph_observation",
        nodeId: "node-g",
        observedAt: t2,
        subject: { ticketGraphId: graphMissingTurn },
        payload: {
          operation: "status",
          replica: { copyRoot: "/wt-g", configPath: "star-tickets.json" },
          completeness: "partial_write",
          ticketChangeOrigin: {
            sessionId: "ses_not_here_yet",
            turnId: "trn_not_here_yet",
          },
          items: [
            {
              changeId: "tch_tg_cli_late",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: b01.blobHash,
            },
          ],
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
        nodeId: "node-g",
        sentAt: t2,
        blobs: [b01, b02, b03, b04, bSame, attBlob],
        facts,
      }),
    });
    assert.equal(ingestRes.status, 200, await ingestRes.text());

    const readEnv = {
      STAR_HUB_READ_URL: hub.baseUrl,
      STAR_HUB_READ_TOKEN: READ_TOKEN,
    };

    // Schema discovery: unified command present, export-graph removed.
    const groupSchemaRun = await runStarHub({
      args: ["tickets", "--schema"],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(groupSchemaRun.exitCode, 0, groupSchemaRun.stderr);
    const groupDoc = JSON.parse(groupSchemaRun.stdout) as {
      readonly children: readonly {
        readonly command?: string;
        readonly name?: string;
      }[];
    };
    assert.equal(
      groupDoc.children.some(
        (c) => c.command === "exportGraph" || c.name === "export-graph",
      ),
      false,
    );

    const schemaRun = await runStarHub({
      args: ["tickets", "export", "--schema"],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(schemaRun.exitCode, 0, schemaRun.stderr);
    const schemaDoc = JSON.parse(schemaRun.stdout) as {
      readonly command: string;
      readonly name: string;
    };
    assert.equal(schemaDoc.command, "ticketsExport");
    assert.equal(schemaDoc.name, "export");

    // Removed export-graph command fails with usage exit code 2 without creating outDir.
    const removedOut = path.join(dir, "removed-cmd-out");
    const removedRun = await runStarHub({
      args: ["tickets", "export-graph", graphMain, "--out", removedOut],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(removedRun.exitCode, 2);
    assert.equal(removedRun.stdout, "");
    assert.equal(existsSync(removedOut), false);

    // Local preflight rejects --include-write-turns without --graph or with --node/--from/--to
    // before touching --out or sending any HTTP request.
    let preflightHttpHits = 0;
    const preflightTrap = await listenNodeServer((_req, res) => {
      preflightHttpHits += 1;
      res.writeHead(500);
      res.end();
    });
    try {
      const preflightEnv = {
        STAR_HUB_READ_URL: preflightTrap.url,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
      };
      for (const badArgs of [
        ["tickets", "export", "--include-write-turns"],
        [
          "tickets",
          "export",
          "--graph",
          graphMain,
          "--node",
          "node-g",
          "--include-write-turns",
        ],
        [
          "tickets",
          "export",
          "--graph",
          graphMain,
          "--from",
          "2026-12-20T00:00:00Z",
          "--include-write-turns",
        ],
        [
          "tickets",
          "export",
          "--graph",
          graphMain,
          "--to",
          "2026-12-20T23:59:59Z",
          "--include-write-turns",
        ],
      ]) {
        const preflightOut = path.join(
          dir,
          `preflight-${String(badArgs.length)}-${badArgs[badArgs.length - 2] ?? "x"}`,
        );
        const badRun = await runStarHub({
          args: [...badArgs, "--out", preflightOut],
          env: preflightEnv,
          cwd: dir,
        });
        assert.equal(badRun.exitCode, 2, badArgs.join(" "));
        assert.equal(
          (JSON.parse(badRun.stderr) as { readonly kind: string }).kind,
          "usageFailure",
        );
        assert.equal(existsSync(preflightOut), false);
      }
      assert.equal(preflightHttpHits, 0);
    } finally {
      await preflightTrap.close();
    }

    const exportHelpRun = await runStarHub({
      args: ["tickets", "export", "--help"],
      env: {},
      cwd: dir,
    });
    assert.equal(exportHelpRun.exitCode, 0, exportHelpRun.stderr);
    assert.match(exportHelpRun.stdout, /Constraints/u);
    assert.match(exportHelpRun.stdout, /--include-write-turns/u);

    const exportInputSchemaRun = await runStarHub({
      args: ["tickets", "export", "--schema=input"],
      env: {},
      cwd: dir,
    });
    assert.equal(exportInputSchemaRun.exitCode, 0, exportInputSchemaRun.stderr);
    const exportInputDoc = JSON.parse(exportInputSchemaRun.stdout) as {
      readonly usageConstraints: readonly {
        readonly kind: string;
        readonly all?: readonly { readonly field: string }[];
        readonly onMatch?: {
          readonly require?: readonly string[];
          readonly forbid?: readonly string[];
        };
      }[];
    };
    assert.ok(
      exportInputDoc.usageConstraints.some(
        (c) =>
          c.kind === "when" &&
          c.all?.some((f) => f.field === "includeWriteTurns") === true &&
          c.onMatch?.require?.includes("graph") === true &&
          c.onMatch.forbid?.includes("node") === true &&
          c.onMatch.forbid.includes("from") === true &&
          c.onMatch.forbid.includes("to") === true,
      ),
    );

    // Ingest token rejected with FORBIDDEN (403).
    const forbiddenRun = await runStarHub({
      args: [
        "tickets",
        "export",
        "--graph",
        graphMain,
        "--include-write-turns",
        "--out",
        path.join(dir, "forbid-out"),
      ],
      env: {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: INGEST_TOKEN,
      },
      cwd: dir,
    });
    assert.equal(forbiddenRun.exitCode, 1);
    assert.equal(parseEnvelopeFailure(forbiddenRun.stderr).code, "FORBIDDEN");

    // Unknown graph returns notFound.
    const unknownOut = path.join(dir, "unknown-out");
    const unknownRun = await runStarHub({
      args: [
        "tickets",
        "export",
        "--graph",
        "tg_000000000000000000000000",
        "--include-write-turns",
        "--out",
        unknownOut,
      ],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(unknownRun.exitCode, 1);
    const unknownFail = parseEnvelopeFailure(unknownRun.stderr);
    assert.equal(unknownFail.variant, "notFound");
    assert.equal(unknownFail.code, "NOT_FOUND");
    assert.equal(existsSync(unknownOut), false);

    // Golden export with --strict.
    const outDir = path.join(dir, "graph-export");
    mkdirSync(outDir);
    writeFileSync(path.join(outDir, "notes.txt"), "keep-unrelated", "utf8");
    const exportRun = await runStarHub({
      args: [
        "tickets",
        "export",
        "--graph",
        graphMain,
        "--include-write-turns",
        "--out",
        outDir,
        "--strict",
      ],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(exportRun.exitCode, 0, exportRun.stderr);
    const summary = archiveExportOutputSchema.parse(
      parseEnvelopeData(exportRun.stdout),
    );
    assert.equal(summary.exportKind, "ticket_graph");
    assert.equal(summary.complete, true);
    assert.equal(summary.gapsCount, 0);
    assert.equal(summary.inlineAttachmentsDownloaded, 1);
    assert.equal(summary.externalReferencesCount, 1);
    assert.equal(trap.requestCount(), 0);

    // Text mode output works too.
    const textOutDir = path.join(dir, "graph-export-text");
    const textRun = await runStarHub({
      args: [
        "tickets",
        "export",
        "--graph",
        graphMain,
        "--include-write-turns",
        "--out",
        textOutDir,
        "--output",
        "text",
      ],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(textRun.exitCode, 0, textRun.stderr);
    assert.match(textRun.stdout, /kind=ticket_graph/u);
    assert.match(textRun.stdout, /downloaded=1/u);

    // Overwrite protection preserves existing export & sibling notes.txt.
    const origArchive = readFileSync(
      path.join(outDir, "archive.jsonl"),
      "utf8",
    );
    const overwriteRun = await runStarHub({
      args: [
        "tickets",
        "export",
        "--graph",
        graphMain,
        "--include-write-turns",
        "--out",
        outDir,
      ],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(overwriteRun.exitCode, 1);
    assert.equal(
      parseEnvelopeFailure(overwriteRun.stderr).code,
      "EXPORT_DESTINATION_EXISTS",
    );
    assert.equal(
      readFileSync(path.join(outDir, "archive.jsonl"), "utf8"),
      origArchive,
    );
    assert.equal(
      readFileSync(path.join(outDir, "notes.txt"), "utf8"),
      "keep-unrelated",
    );

    // Delayed/unarchived write turn: non-strict succeeds with gap; --strict fails without creating outDir.
    const lateNonStrict = path.join(dir, "late-non-strict");
    const lateOk = await runStarHub({
      args: [
        "tickets",
        "export",
        "--graph",
        graphMissingTurn,
        "--include-write-turns",
        "--out",
        lateNonStrict,
      ],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(lateOk.exitCode, 0, lateOk.stderr);
    const lateSummary = archiveExportOutputSchema.parse(
      parseEnvelopeData(lateOk.stdout),
    );
    assert.equal(lateSummary.complete, false);
    assert.equal(lateSummary.gapsCount, 1);

    const lateStrict = path.join(dir, "late-strict");
    const lateReject = await runStarHub({
      args: [
        "tickets",
        "export",
        "--graph",
        graphMissingTurn,
        "--include-write-turns",
        "--out",
        lateStrict,
        "--strict",
      ],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(lateReject.exitCode, 1);
    assert.equal(
      parseEnvelopeFailure(lateReject.stderr).code,
      "EXPORT_INCOMPLETE",
    );
    assert.equal(existsSync(lateStrict), false);

    // Read-only review turn excluded from graph export remains queryable via execution-events and export.
    const roEventsRun = await runStarHub({
      args: ["execution-events", "--turn", "trn_tg_cli_ro"],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(roEventsRun.exitCode, 0, roEventsRun.stderr);
    const roEvents = hubExecutionEventsPageResponseSchema.parse(
      parseEnvelopeData(roEventsRun.stdout),
    );
    assert.ok(roEvents.items.some((e) => e.turnId === "trn_tg_cli_ro"));

    const roExportDir = path.join(dir, "ro-export");
    const roExportRun = await runStarHub({
      args: ["export", "--turn", "trn_tg_cli_ro", "--out", roExportDir],
      env: readEnv,
      cwd: dir,
    });
    assert.equal(roExportRun.exitCode, 0, roExportRun.stderr);
    const roRecords = readFileSync(
      path.join(roExportDir, "archive.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));
    assert.ok(
      roRecords.some(
        (r) => r.recordType === "turn" && r.turnId === "trn_tg_cli_ro",
      ),
    );

    // Stop Hub completely, move export directory, and verify offline line-by-line reading & attachment bytes.
    await hub.stop();
    hubStopped = true;
    const movedDir = path.join(dir, "moved-graph-export");
    renameSync(outDir, movedDir);
    const records = readFileSync(path.join(movedDir, "archive.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));
    assert.equal(
      records.filter((r) => r.recordType === "ticket_change").length,
      4,
    );
    assert.equal(records.filter((r) => r.recordType === "turn").length, 1);
    assert.equal(
      records.filter((r) => r.recordType === "turn_observation").length,
      2,
    );
    assert.equal(
      records.filter((r) => r.recordType === "transcript_entry").length,
      4,
    );
    assert.equal(
      records.filter((r) => r.recordType === "usage_ledger").length,
      1,
    );
    assert.equal(
      records.filter((r) => r.recordType === "quota_snapshot").length,
      1,
    );
    assert.equal(
      Buffer.compare(readFileSync(path.join(movedDir, attRelPath)), attBytes),
      0,
    );

    // Protocol header mismatch rejects legacy response without writing files.
    const legacyServer = await listenNodeServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/x-ndjson",
        [HUB_ARCHIVE_PROTOCOL_HEADER]: "1",
      });
      res.end('{"shouldNot":"write"}\n');
    });
    try {
      const compatOut = path.join(dir, "compat-out");
      const compatRun = await runStarHub({
        args: [
          "tickets",
          "export",
          "--graph",
          graphMain,
          "--include-write-turns",
          "--out",
          compatOut,
        ],
        env: {
          STAR_HUB_READ_URL: legacyServer.url,
          STAR_HUB_READ_TOKEN: READ_TOKEN,
        },
        cwd: dir,
      });
      assert.equal(compatRun.exitCode, 1);
      assert.equal(
        parseEnvelopeFailure(compatRun.stderr).code,
        "PROTOCOL_INCOMPATIBLE",
      );
      assert.equal(existsSync(compatOut), false);
    } finally {
      await legacyServer.close();
    }

    // Mid-stream truncation leaves sibling file intact and writes no partial archive.jsonl.
    const interruptedServer = await listenNodeServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/x-ndjson",
        [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
      });
      res.write('{"partial":');
      res.destroy();
    });
    try {
      const interruptOut = path.join(dir, "interrupt-out");
      mkdirSync(interruptOut);
      writeFileSync(path.join(interruptOut, "keep.txt"), "safe", "utf8");
      const interruptRun = await runStarHub({
        args: [
          "tickets",
          "export",
          "--graph",
          graphMain,
          "--include-write-turns",
          "--out",
          interruptOut,
        ],
        env: {
          STAR_HUB_READ_URL: interruptedServer.url,
          STAR_HUB_READ_TOKEN: READ_TOKEN,
        },
        cwd: dir,
      });
      assert.equal(interruptRun.exitCode, 1);
      assert.equal(existsSync(path.join(interruptOut, "archive.jsonl")), false);
      assert.equal(
        readFileSync(path.join(interruptOut, "keep.txt"), "utf8"),
        "safe",
      );
    } finally {
      await interruptedServer.close();
    }
  });
});
