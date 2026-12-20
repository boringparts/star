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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  archiveExportOutputSchema,
  archiveExportRecordSchema,
  buildSafeAttachmentExportPath,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  hubExecutionEventsPageResponseSchema,
  hubSessionDetailResponseSchema,
  hubTurnDetailResponseSchema,
  type AgentSession,
  type ArchiveExportRecord,
  type HubExecutionEventItem,
  type QuotaSnapshot,
  type ToolCall,
  type Turn,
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
        args: [
          "execution-events",
          "--kind",
          "turn_observation",
          "--turn",
          "trn_ee_a",
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(thRun.runtime), 0, thRun.stderr());
      const th = parseData(
        thRun.stdout(),
        hubExecutionEventsPageResponseSchema,
      );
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

  void it(
    "filters execution-events by --kind and session-scoped --tool-call, rejects missing --session and protocol mismatch, handles empty vs 404, survives Hub restart, and removes duplicate history commands",
    { timeout: 60_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-exec-cli-"));
      const dbPath = path.join(workDir, "hub.sqlite");
      let hub = await startBuiltHubServer({
        dbPath,
        ingestToken: "tok_ingest_ee_u",
        readToken: "tok_read_ee_u",
      });
      let hubStopped = false;
      t.after(async () => {
        if (!hubStopped) {
          await hub.stop();
        }
        rmSync(workDir, { recursive: true, force: true });
      });

      const t0 = "2026-12-12T10:00:00.000Z";
      const t1 = "2026-12-12T10:00:05.000Z";
      const t2 = "2026-12-12T10:00:10.000Z";
      const target = { harness: "mcode", model: "acme/review-v1" };
      const wsA = {
        mode: "worktree" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/wt/ses_cli_u_a",
        repoRoot: "/repo",
        worktreePath: "/wt/ses_cli_u_a",
        baseCommit: "1111111111111111111111111111111111111111",
        keepWorktree: false,
        worktreeRetained: true,
        worktreeRetainedReason: "shared_in_use" as const,
        worktreeRetainedDetail: "Active reviewer.",
      };
      const sesAClose: AgentSession = {
        sessionId: "ses_cli_u_a",
        nodeId: "node-u-a",
        lifecycle: "closed",
        summaryStatus: "closed",
        executionTarget: target,
        effortSelection: "harness_default",
        workspace: wsA,
        archiveMode: "hub",
        archiveHubUrl: hub.baseUrl,
        allowNestedDispatch: false,
        nativeContextRecoverable: false,
        turnCount: 1,
        latestTurnId: "trn_cli_u_a",
        latestTurnStatus: "completed",
        createdAt: t0,
        updatedAt: t1,
        closedAt: t1,
      };
      const sesBOpen: AgentSession = {
        sessionId: "ses_cli_u_b",
        nodeId: "node-u-b",
        lifecycle: "open",
        summaryStatus: "running",
        executionTarget: target,
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: "/repo",
          effectiveCwd: "/repo",
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub",
        archiveHubUrl: hub.baseUrl,
        allowNestedDispatch: false,
        nativeContextRecoverable: true,
        turnCount: 1,
        latestTurnId: "trn_cli_u_b",
        latestTurnStatus: "running",
        createdAt: t0,
        updatedAt: t0,
      };
      const turnDone: Turn = {
        turnId: "trn_cli_u_a",
        sessionId: "ses_cli_u_a",
        turnSeq: 1,
        status: "completed",
        replyDeliveryStatus: "delivered",
        requestedTarget: target,
        effortSelection: "harness_default",
        resultText: "done",
        hasTranscriptGap: false,
        startedAt: t0,
        endedAt: t1,
      };
      const turnLateRun: Turn = {
        turnId: "trn_cli_u_a",
        sessionId: "ses_cli_u_a",
        turnSeq: 1,
        status: "running",
        replyDeliveryStatus: "pending",
        requestedTarget: target,
        effortSelection: "harness_default",
        promptText: "check",
        hasTranscriptGap: false,
        startedAt: t0,
      };
      const makeTool = (
        sessionId: string,
        turnId: string,
        status: ToolCall["status"],
        endedAt?: string,
      ): ToolCall => ({
        toolCallId: "call_same",
        sessionId,
        turnId,
        toolName: "shell",
        status,
        completeness: status === "started" ? "unknown" : "complete",
        startedAt: t0,
        ...(endedAt !== undefined ? { endedAt } : {}),
      });

      const postBatch = async (body: unknown) => {
        const res = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${hub.ingestToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
      };

      await postBatch(
        buildTestBatch({
          nodeId: "node-u-a",
          sentAt: t2,
          sessions: [
            { factId: "fct_cu_sa_close", observedAt: t1, session: sesAClose },
          ],
          worktreeReclamations: [
            {
              factId: "fct_cu_reclaim_a",
              sessionId: "ses_cli_u_a",
              observedAt: t2,
              payload: {
                worktreePath: "/wt/ses_cli_u_a",
                repoRoot: "/repo",
                baseCommit: "1111111111111111111111111111111111111111",
                outcome: "reclaimed",
                reclamation: {
                  reclaimedAt: t2,
                  commitHash: "3333333333333333333333333333333333333333",
                  preservedGitRef: "refs/star/sessions/ses_cli_u_a",
                },
              },
            },
          ],
          turns: [{ factId: "fct_cu_ta_done", observedAt: t1, turn: turnDone }],
          toolCalls: [
            {
              factId: "fct_cu_tca_done",
              observedAt: t1,
              toolCall: makeTool("ses_cli_u_a", "trn_cli_u_a", "completed", t1),
            },
          ],
        }),
      );
      await postBatch(
        buildTestBatch({
          nodeId: "node-u-a",
          sentAt: t2,
          turns: [
            { factId: "fct_cu_ta_run", observedAt: t0, turn: turnLateRun },
          ],
          toolCalls: [
            {
              factId: "fct_cu_tca_start",
              observedAt: t0,
              toolCall: makeTool("ses_cli_u_a", "trn_cli_u_a", "started"),
            },
          ],
        }),
      );
      await postBatch(
        buildTestBatch({
          nodeId: "node-u-b",
          sentAt: t2,
          sessions: [
            { factId: "fct_cu_sb_open", observedAt: t0, session: sesBOpen },
          ],
          toolCalls: [
            {
              factId: "fct_cu_tcb_fail",
              observedAt: t1,
              toolCall: makeTool("ses_cli_u_b", "trn_cli_u_b", "failed", t1),
            },
          ],
        }),
      );

      // Restart Hub against the same sqlite DB to simulate post-restart independent consumer reads.
      await hub.stop();
      hub = await startBuiltHubServer({
        dbPath,
        ingestToken: "tok_ingest_ee_u",
        readToken: "tok_read_ee_u",
      });
      const readEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      // 1. --tool-call without --session must fail BAD_REQUEST (exit 1) before network call.
      const missingSesRun = createRuntime({
        args: ["execution-events", "--tool-call", "call_same"],
        cwd: workDir,
        env: {
          STAR_HUB_READ_URL: "http://127.0.0.1:1",
          STAR_HUB_READ_TOKEN: "tok",
        },
      });
      assert.equal(await runCli(missingSesRun.runtime), 1);
      assert.match(missingSesRun.stderr(), /BAD_REQUEST/u);

      // 2. Session-scoped --tool-call isolates identical toolCallIds and shows top-level toolCallId.
      const toolARun = createRuntime({
        args: [
          "execution-events",
          "--kind",
          "tool_call_observation",
          "--session",
          "ses_cli_u_a",
          "--tool-call",
          "call_same",
          "--limit",
          "1",
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(toolARun.runtime), 0, toolARun.stderr());
      const toolAP1 = parseData(
        toolARun.stdout(),
        hubExecutionEventsPageResponseSchema,
      );
      assert.deepStrictEqual(
        toolAP1.items.map((i) => [i.factId, i.sessionId, i.toolCallId]),
        [["fct_cu_tca_start", "ses_cli_u_a", "call_same"]],
      );
      assert.ok(toolAP1.nextCursor !== undefined);

      // Reusing cursor with altered --session fails cleanly (exit 1).
      const crossCursorRun = createRuntime({
        args: [
          "execution-events",
          "--kind",
          "tool_call_observation",
          "--session",
          "ses_cli_u_b",
          "--tool-call",
          "call_same",
          "--cursor",
          toolAP1.nextCursor,
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(crossCursorRun.runtime), 1);

      const toolATextRun = createRuntime({
        args: [
          "execution-events",
          "--kind",
          "tool_call_observation",
          "--session",
          "ses_cli_u_a",
          "--tool-call",
          "call_same",
          "--output",
          "text",
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(
        await runCli(toolATextRun.runtime),
        0,
        toolATextRun.stderr(),
      );
      assert.match(toolATextRun.stdout(), /tool=call_same/u);
      assert.match(toolATextRun.stdout(), /status=started/u);
      assert.match(toolATextRun.stdout(), /status=completed/u);

      const toolBRun = createRuntime({
        args: [
          "execution-events",
          "--kind",
          "tool_call_observation",
          "--session",
          "ses_cli_u_b",
          "--tool-call",
          "call_same",
        ],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(toolBRun.runtime), 0, toolBRun.stderr());
      const toolBPage = parseData(
        toolBRun.stdout(),
        hubExecutionEventsPageResponseSchema,
      );
      assert.deepStrictEqual(
        toolBPage.items.map((i) => [i.factId, i.sessionId, i.toolCallId]),
        [["fct_cu_tcb_fail", "ses_cli_u_b", "call_same"]],
      );

      // 3. Session close and worktree_reclamation survive restart without regressing current session/turn views.
      const sesHistRun = createRuntime({
        args: ["execution-events", "--session", "ses_cli_u_a"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(sesHistRun.runtime), 0, sesHistRun.stderr());
      const sesHist = parseData(
        sesHistRun.stdout(),
        hubExecutionEventsPageResponseSchema,
      );
      assert.ok(sesHist.items.some((i) => i.factId === "fct_cu_sa_close"));
      assert.ok(sesHist.items.some((i) => i.factId === "fct_cu_reclaim_a"));

      const sesDetailRun = createRuntime({
        args: ["session", "ses_cli_u_a"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(
        await runCli(sesDetailRun.runtime),
        0,
        sesDetailRun.stderr(),
      );
      const sesDetail = parseData(
        sesDetailRun.stdout(),
        hubSessionDetailResponseSchema,
      );
      assert.equal(sesDetail.session.workspace.worktreeRetained, false);

      const trnDetailRun = createRuntime({
        args: ["turn", "trn_cli_u_a"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(
        await runCli(trnDetailRun.runtime),
        0,
        trnDetailRun.stderr(),
      );
      const trnDetail = parseData(
        trnDetailRun.stdout(),
        hubTurnDetailResponseSchema,
      );
      assert.equal(trnDetail.turn.status, "completed");

      // 4. Valid no-match returns exit 0 empty list; detail lookup returns exit 1 NOT_FOUND.
      const emptyRun = createRuntime({
        args: ["execution-events", "--session", "ses_absent"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(emptyRun.runtime), 0, emptyRun.stderr());
      assert.deepStrictEqual(
        parseData(emptyRun.stdout(), hubExecutionEventsPageResponseSchema),
        { items: [] },
      );
      const notFoundRun = createRuntime({
        args: ["session", "ses_absent"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(notFoundRun.runtime), 1);
      assert.match(notFoundRun.stderr(), /NOT_FOUND/u);

      // 5. Protocol mismatch or missing header must fail (never empty list).
      const badProtoServer = http.createServer((req, res) => {
        if (req.url?.startsWith("/api/v2/execution-events")) {
          res.writeHead(200, {
            "content-type": "application/json",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: "0",
          });
          res.end(JSON.stringify({ items: [] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        badProtoServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = badProtoServer.address();
        assert.ok(addr !== null && typeof addr !== "string");
        const mismatchRun = createRuntime({
          args: ["execution-events"],
          cwd: workDir,
          env: {
            STAR_HUB_READ_URL: `http://127.0.0.1:${String(addr.port)}`,
            STAR_HUB_READ_TOKEN: "tok",
          },
        });
        assert.equal(await runCli(mismatchRun.runtime), 1);
        assert.match(mismatchRun.stderr(), /PROTOCOL_INCOMPATIBLE/u);
      } finally {
        await new Promise<void>((resolve) =>
          badProtoServer.close(() => resolve()),
        );
      }

      // 6. Removed duplicate commands exit 2 and are absent from --schema directory.
      for (const removedArgs of [
        ["session-history", "ses_cli_u_a"],
        ["turn-history", "trn_cli_u_a"],
        ["tool-history", "ses_cli_u_a", "call_same"],
      ]) {
        const removedRun = createRuntime({
          args: removedArgs,
          cwd: workDir,
          env: readEnv,
        });
        assert.equal(
          await runCli(removedRun.runtime),
          2,
          `Expected usage exit 2 for ${removedArgs.join(" ")}`,
        );
      }
      const rootSchemaRun = createRuntime({
        args: ["--schema"],
        cwd: workDir,
        env: readEnv,
      });
      assert.equal(await runCli(rootSchemaRun.runtime), 0);
      const rootSchema = JSON.parse(rootSchemaRun.stdout()) as {
        readonly children: readonly { readonly name: string }[];
      };
      const names = new Set(rootSchema.children.map((c) => c.name));
      assert.equal(names.has("execution-events"), true);
      assert.equal(names.has("session-history"), false);
      assert.equal(names.has("turn-history"), false);
      assert.equal(names.has("tool-history"), false);
    },
  );
});
