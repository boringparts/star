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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  archiveExportOutputSchema,
  archiveExportRecordSchema,
  buildSafeAttachmentExportPath,
  hubExecutionEventsPageResponseSchema,
  hubTurnHistoryPageResponseSchema,
  type ArchiveExportRecord,
  type HubExecutionEventItem,
  type QuotaSnapshot,
  type ToolCall,
  type UsageLedgerEntry,
} from "@star/protocol";
import { z } from "zod";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  startBuiltHubServer,
} from "../support/hub-test-harness.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function createRuntime(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): {
  readonly runtime: CliRuntime;
  readonly stdout: () => string;
  readonly stderr: () => string;
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    runtime: {
      argv: ["node", "star-hub", ...options.args],
      cwd: options.cwd,
      env: options.env,
      identity,
      write: (chunk) => {
        if (chunk.destination === "stdout") {
          out.push(chunk.chunk);
        } else {
          err.push(chunk.chunk);
        }
      },
    },
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

function parseData<T>(stdout: string, schema: z.ZodType<T>): T {
  const env = JSON.parse(stdout) as {
    readonly schemaVersion: string;
    readonly kind: string;
    readonly data: unknown;
  };
  assert.equal(env.schemaVersion, "3");
  assert.equal(env.kind, "data");
  return schema.parse(env.data);
}

void describe("star-hub execution-events and v2 execution export", () => {
  void it(
    "supports discovery, auth boundaries, two-node execution-events pagination, delayed facts, offline archive verification, strict mode, and three-name conflict protection",
    { timeout: 60_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-exec-exp-"));
      const hub = await startBuiltHubServer({
        ingestToken: "tok_ingest_ee_cli",
        readToken: "tok_read_ee_cli",
      });
      let hubStopped = false;
      t.after(async () => {
        if (!hubStopped) {
          await hub.stop();
        }
        rmSync(workDir, { recursive: true, force: true });
      });

      const tPrior = "2026-12-12T08:00:00.000Z";
      const tWinStart = "2026-12-12T10:00:00.000Z";
      const tMid = "2026-12-12T10:02:00.000Z";
      const tDelayed = "2026-12-12T10:03:00.000Z";
      const tWinEnd = "2026-12-12T10:05:00.000Z";
      const tAfter = "2026-12-12T10:10:00.000Z";
      const tLateSent = "2026-12-12T18:00:00.000Z";

      const attBytes = Buffer.from("offline-attachment-payload", "utf8");
      const attSha = sha256Hex(attBytes);
      const sameText = "repeated identical body";
      const sameBuf = Buffer.from(sameText, "utf8");
      const sameHash = sha256Hex(sameBuf);
      const attRelPath = buildSafeAttachmentExportPath(
        "att_cli_1",
        "proof.txt",
      );

      const priorQuota: QuotaSnapshot = {
        snapshotId: "qsn_cli_prior",
        nodeId: "node-alpha",
        harness: "codex",
        observedAt: tPrior,
        windows: [
          {
            scope: "unknown",
            windowKey: "rolling",
            usedPercent: 25,
            remainingPercent: 75,
          },
        ],
      };
      const toolDone: ToolCall = {
        toolCallId: "call_1",
        sessionId: "ses_ee_a",
        turnId: "trn_ee_a",
        toolName: "bash",
        status: "completed",
        startedAt: tMid,
        endedAt: tDelayed,
        durationMs: 60_000,
        completeness: "complete",
      };
      const sparseLedger: UsageLedgerEntry = {
        ledgerId: "ldg_ee_1",
        nodeId: "node-alpha",
        sessionId: "ses_ee_a",
        turnId: "trn_ee_a",
        harness: "codex",
        observedAt: tMid,
        tokens: { inputTokens: 0 },
        usageIncomplete: true,
        cost: {
          rawAmount: 0,
          currency: "USD",
          source: "harness_reported_actual",
        },
        quotaSnapshotId: "qsn_cli_prior",
      };

      const ingestA = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${hub.ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(
          buildTestBatch({
            nodeId: "node-alpha",
            sentAt: tAfter,
            blobs: [
              {
                blobHash: attSha,
                byteLength: attBytes.byteLength,
                encoding: "base64",
                contentBase64: attBytes.toString("base64"),
              },
              {
                blobHash: sameHash,
                byteLength: sameBuf.byteLength,
                encoding: "base64",
                contentBase64: sameBuf.toString("base64"),
              },
            ],
            attachments: [
              {
                attachmentId: "att_cli_1",
                sessionId: "ses_ee_a",
                turnId: "trn_ee_a",
                delivery: "inline_bytes",
                originalName: "proof.txt",
                byteLength: attBytes.byteLength,
                sha256: attSha,
                relativeExportPath: attRelPath,
                blobHash: attSha,
              },
            ],
            sessions: [
              {
                factId: "fct_ee_ses_open",
                observedAt: tWinStart,
                session: {
                  sessionId: "ses_ee_a",
                  nodeId: "node-alpha",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: {
                    harness: "codex",
                    model: "gpt-5",
                    effort: "medium",
                  },
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.8.0",
                    provider: "openai",
                    model: "gpt-5-session-level",
                  },
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_ee_a",
                  latestTurnStatus: "running",
                  createdAt: tWinStart,
                  updatedAt: tWinStart,
                },
              },
            ],
            turns: [
              {
                factId: "fct_ee_turn_run",
                observedAt: tWinStart,
                turn: {
                  turnId: "trn_ee_a",
                  sessionId: "ses_ee_a",
                  turnSeq: 1,
                  status: "running",
                  daemonVersion: "0.3.0-ee",
                  replyDeliveryStatus: "pending",
                  requestedTarget: {
                    harness: "codex",
                    model: "gpt-5",
                    effort: "medium",
                  },
                  effortSelection: "explicit",
                  hasTranscriptGap: false,
                  startedAt: tWinStart,
                },
              },
              {
                factId: "fct_ee_turn_done",
                observedAt: tAfter,
                turn: {
                  turnId: "trn_ee_a",
                  sessionId: "ses_ee_a",
                  turnSeq: 1,
                  status: "completed",
                  daemonVersion: "0.3.0-ee",
                  replyDeliveryStatus: "delivered",
                  requestedTarget: {
                    harness: "codex",
                    model: "gpt-5",
                    effort: "medium",
                  },
                  effortSelection: "explicit",
                  resultText: "done",
                  hasTranscriptGap: false,
                  startedAt: tWinStart,
                  endedAt: tAfter,
                },
              },
            ],
            toolCalls: [
              {
                factId: "fct_ee_tool_done",
                observedAt: tDelayed,
                toolCall: toolDone,
              },
            ],
            transcriptEntries: [
              {
                factId: "fct_ee_tx_1",
                observedAt: tMid,
                entry: {
                  entryId: "ent_ee_1",
                  sessionId: "ses_ee_a",
                  turnId: "trn_ee_a",
                  sequence: 1,
                  observedAt: tMid,
                  source: "harness",
                  kind: "assistant_message",
                  role: "standalone",
                  contentBlobHash: sameHash,
                  byteLength: sameBuf.byteLength,
                  completeness: "complete",
                },
              },
              {
                factId: "fct_ee_tx_2",
                observedAt: tMid,
                entry: {
                  entryId: "ent_ee_2",
                  sessionId: "ses_ee_a",
                  turnId: "trn_ee_a",
                  sequence: 2,
                  observedAt: tMid,
                  source: "harness",
                  kind: "assistant_message",
                  role: "standalone",
                  contentBlobHash: sameHash,
                  byteLength: sameBuf.byteLength,
                  completeness: "complete",
                },
              },
              {
                factId: "fct_ee_tx_att",
                observedAt: tMid,
                entry: {
                  entryId: "ent_ee_att",
                  sessionId: "ses_ee_a",
                  turnId: "trn_ee_a",
                  sequence: 3,
                  observedAt: tMid,
                  source: "harness",
                  kind: "attachment",
                  role: "standalone",
                  byteLength: attBytes.byteLength,
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_cli_1",
                    delivery: "inline_bytes",
                    originalName: "proof.txt",
                    byteLength: attBytes.byteLength,
                    sha256: attSha,
                    relativeExportPath: attRelPath,
                  },
                },
              },
            ],
            usageLedger: [
              {
                factId: "fct_ee_ldg",
                observedAt: tMid,
                entry: sparseLedger,
              },
            ],
            quotaSnapshots: [priorQuota],
          }),
        ),
      });
      assert.equal(ingestA.status, 200, await ingestA.text());

      // Offline-delayed transcript entry + node-b session inside window.
      const ingestDelayed = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${hub.ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(
          buildTestBatch({
            nodeId: "node-alpha",
            sentAt: tLateSent,
            transcriptEntries: [
              {
                factId: "fct_ee_tx_delayed",
                observedAt: tDelayed,
                entry: {
                  entryId: "ent_ee_delayed",
                  sessionId: "ses_ee_a",
                  turnId: "trn_ee_a",
                  sequence: 4,
                  observedAt: tDelayed,
                  source: "harness",
                  kind: "assistant_message",
                  role: "final",
                  contentText: "delayed arrival",
                  byteLength: Buffer.byteLength("delayed arrival", "utf8"),
                  completeness: "complete",
                },
              },
            ],
          }),
        ),
      });
      assert.equal(ingestDelayed.status, 200, await ingestDelayed.text());

      const ingestB = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${hub.ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(
          buildTestBatch({
            nodeId: "node-beta",
            sentAt: tMid,
            sessions: [
              {
                factId: "fct_ee_ses_b",
                observedAt: tMid,
                session: {
                  sessionId: "ses_ee_b",
                  nodeId: "node-beta",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: { harness: "opencode", model: "p/m" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo-b",
                    effectiveCwd: "/repo-b",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 0,
                  createdAt: tMid,
                  updatedAt: tMid,
                },
              },
            ],
          }),
        ),
      });
      assert.equal(ingestB.status, 200, await ingestB.text());

      const readEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      // 1. Discovery (--help, --schema).
      const helpRun = createRuntime({
        args: ["execution-events", "--help"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(helpRun.runtime), 0);
      assert.match(helpRun.stdout(), /original observedAt/u);

      const schemaRun = createRuntime({
        args: ["execution-events", "--schema"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(schemaRun.runtime), 0);
      const schemaSummary = JSON.parse(schemaRun.stdout()) as {
        readonly command: string;
        readonly name: string;
      };
      assert.equal(schemaSummary.command, "executionEvents");
      assert.equal(schemaSummary.name, "execution-events");

      // 2. Auth failures (401 invalid token, 403 ingest token).
      const unauthRun = createRuntime({
        args: ["execution-events"],
        cwd: workDir,
        env: { STAR_HUB_READ_URL: hub.baseUrl, STAR_HUB_READ_TOKEN: "wrong" },
      });
      assert.equal(await runCli(unauthRun.runtime), 1);
      assert.match(unauthRun.stderr(), /UNAUTHORIZED/u);

      const forbiddenRun = createRuntime({
        args: ["execution-events"],
        cwd: workDir,
        env: {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: hub.ingestToken,
        },
      });
      assert.equal(await runCli(forbiddenRun.runtime), 1);
      assert.match(forbiddenRun.stderr(), /FORBIDDEN/u);

      // 3. Paginate execution-events across both nodes (structured + text NextCursor).
      const textPage1 = createRuntime({
        args: [
          "execution-events",
          "--from",
          tWinStart,
          "--to",
          tWinEnd,
          "--limit",
          "2",
          "--output",
          "text",
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(textPage1.runtime), 0, textPage1.stderr());
      assert.match(textPage1.stdout(), /ExecutionEvents: count=2/u);
      assert.match(textPage1.stdout(), /NextCursor: /u);

      const events: HubExecutionEventItem[] = [];
      let cursor: string | undefined;
      do {
        const args = [
          "execution-events",
          "--from",
          tWinStart,
          "--to",
          tWinEnd,
          "--limit",
          "2",
          ...(cursor !== undefined ? ["--cursor", cursor] : []),
        ];
        const r = createRuntime({ args, cwd: workDir, env: readEnv });
        assert.equal(await runCli(r.runtime), 0, r.stderr());
        const page = parseData(
          r.stdout(),
          hubExecutionEventsPageResponseSchema,
        );
        events.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== undefined);

      const ids = events.map((e) => e.factId);
      assert.equal(new Set(ids).size, ids.length);
      assert.ok(ids.includes("fct_ee_tx_delayed"));
      assert.ok(ids.includes("fct_ee_ses_b"));
      assert.equal(ids.includes("fct_ee_turn_done"), false);

      // Partial turn lookup returns full turn history by original turnId.
      const thRun = createRuntime({
        args: ["turn-history", "trn_ee_a"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(thRun.runtime), 0, thRun.stderr());
      const th = parseData(thRun.stdout(), hubTurnHistoryPageResponseSchema);
      assert.deepStrictEqual(th.items.map((item) => item.factId).toSorted(), [
        "fct_ee_turn_done",
        "fct_ee_turn_run",
      ]);

      // 4. Export node-alpha window with English text output, then stop Hub and verify offline after moving directory.
      const exportDir = path.join(workDir, "exec-export-out");
      const exportRun = createRuntime({
        args: [
          "export",
          "--node",
          "node-alpha",
          "--from",
          tWinStart,
          "--to",
          tWinEnd,
          "--strict",
          "--out",
          exportDir,
          "--output",
          "text",
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(exportRun.runtime), 0, exportRun.stderr());
      assert.match(exportRun.stdout(), /kind=execution_window/u);
      assert.match(exportRun.stdout(), /archive\.jsonl/u);

      // Conflict protection against archive.jsonl, transcript.jsonl, and attachments (preserving unrelated files).
      const conflictOut = path.join(workDir, "has-transcript");
      mkdirSync(conflictOut);
      writeFileSync(
        path.join(conflictOut, "transcript.jsonl"),
        "keep-t",
        "utf8",
      );
      writeFileSync(path.join(conflictOut, "notes.txt"), "keep-n", "utf8");
      const conflictRun = createRuntime({
        args: ["export", "--out", conflictOut],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(conflictRun.runtime), 1);
      assert.match(conflictRun.stderr(), /EXPORT_DESTINATION_EXISTS/u);
      assert.equal(
        readFileSync(path.join(conflictOut, "notes.txt"), "utf8"),
        "keep-n",
      );

      // Empty export succeeds into fresh dir and blocks repeat export.
      const emptyDir = path.join(workDir, "empty-exec-export");
      const emptyRun = createRuntime({
        args: [
          "export",
          "--from",
          "2025-01-01T00:00:00Z",
          "--to",
          "2025-01-01T01:00:00Z",
          "--out",
          emptyDir,
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(emptyRun.runtime), 0, emptyRun.stderr());
      const emptyData = parseData(emptyRun.stdout(), archiveExportOutputSchema);
      assert.equal(emptyData.recordsCount, 0);
      assert.equal(readFileSync(emptyData.archivePath, "utf8"), "");

      const repeatEmpty = createRuntime({
        args: [
          "export",
          "--from",
          "2025-01-01T00:00:00Z",
          "--to",
          "2025-01-01T01:00:00Z",
          "--out",
          emptyDir,
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(repeatEmpty.runtime), 1);
      assert.match(repeatEmpty.stderr(), /EXPORT_DESTINATION_EXISTS/u);

      // Stop the Hub server completely, move export directory, and verify every record & attachment offline.
      await hub.stop();
      hubStopped = true;
      const movedDir = path.join(workDir, "exec-export-moved");
      renameSync(exportDir, movedDir);
      assert.equal(existsSync(exportDir), false);

      const archiveRecords: ArchiveExportRecord[] = readFileSync(
        path.join(movedDir, "archive.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));

      const turnRec = archiveRecords.find((r) => r.recordType === "turn");
      assert.ok(turnRec !== undefined && turnRec.recordType === "turn");
      assert.equal(turnRec.daemonVersion, "0.3.0-ee");
      assert.equal(turnRec.observedTarget, undefined);

      const ledgers = archiveRecords.filter(
        (r) => r.recordType === "usage_ledger",
      );
      assert.equal(ledgers.length, 1);
      assert.equal(ledgers[0]?.tokens?.inputTokens, 0);
      assert.equal(ledgers[0]?.tokens?.outputTokens, undefined);
      assert.equal(ledgers[0]?.cost?.rawAmount, 0);

      const quotas = archiveRecords.filter(
        (r) => r.recordType === "quota_snapshot",
      );
      assert.equal(quotas.length, 1);
      assert.equal(quotas[0]?.snapshotId, "qsn_cli_prior");
      assert.equal(quotas[0]?.observedAt, tPrior);

      const txRecords = archiveRecords.filter(
        (r) => r.recordType === "transcript_entry",
      );
      assert.equal(txRecords.length, 4);
      for (const tx of txRecords) {
        assert.equal("usageLedger" in tx, false);
      }
      assert.equal(
        txRecords.filter((t) => t.contentText === sameText).length,
        2,
      );
      assert.equal(
        Buffer.compare(readFileSync(path.join(movedDir, attRelPath)), attBytes),
        0,
      );
    },
  );
});
