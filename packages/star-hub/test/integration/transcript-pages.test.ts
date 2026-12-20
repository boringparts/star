import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  canonicalSha256,
  archiveExportRecordSchema,
  toolCallDetailResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  type AgentSession,
  type HubIngestBatchRequest,
  type ToolCall,
  type TranscriptRecord,
  type Turn,
} from "@star/protocol";
import { hc } from "hono/client";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  startBuiltHubServer,
  TEST_INGEST_TOKEN,
  TEST_READ_TOKEN,
} from "../support/hub-test-harness.ts";

const TEST_IDENTITY = cliCommandIdentity({
  bin: { "star-hub": "./dist/cli.js" },
  version: "0.2.0",
});

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function createCaptureRuntime(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): {
  readonly runtime: CliRuntime;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const runtime: CliRuntime = {
    argv: ["node", "star-hub", ...options.args],
    cwd: options.cwd,
    env: options.env,
    identity: TEST_IDENTITY,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") {
        out += chunk;
      } else {
        err += chunk;
      }
    },
  };
  return {
    runtime,
    stdout: () => out,
    stderr: () => err,
  };
}

function makeSession(sessionId: string, now: string): AgentSession {
  return {
    sessionId,
    nodeId: "node-hub-tx",
    lifecycle: "open",
    summaryStatus: "idle",
    executionTarget: { harness: "codex", model: "gpt-5.4" },
    effortSelection: "harness_default",
    workspace: {
      mode: "inherit",
      requestedCwd: "/tmp/repo",
      effectiveCwd: "/tmp/repo",
      keepWorktree: false,
      worktreeRetained: false,
    },
    archiveMode: "hub",
    archiveHubUrl: "http://127.0.0.1:4310",
    allowNestedDispatch: false,
    nativeContextRecoverable: true,
    turnCount: 2,
    createdAt: now,
    updatedAt: now,
  };
}

function makeTurn(
  sessionId: string,
  turnId: string,
  turnSeq: number,
  startedAt: string,
): Turn {
  return {
    turnId,
    sessionId,
    turnSeq,
    status: "completed",
    requestedTarget: { harness: "codex", model: "gpt-5.4" },
    effortSelection: "harness_default",
    replyDeliveryStatus: "no_reply_body",
    hasTranscriptGap: false,
    startedAt,
    endedAt: startedAt,
  };
}

void describe("star-hub transcript pagination command", () => {
  void it(
    "paginates >50 entries via session/turn prefix-hint lookup, renders locator text with NextCursor, drills down cross-page, matches export, and enforces errors",
    { timeout: 30_000 },
    async () => {
      const hub = await startBuiltHubServer();
      const cwd = mkdtempSync(path.join(tmpdir(), "star-hub-tx-cli-"));
      try {
        const now = "2026-12-16T04:00:00.000Z";
        const sesMain = makeSession("ses_htx_main", now);
        const sesEmpty = makeSession("ses_htx_empty", now);
        const trn1 = makeTurn("ses_htx_main", "trn_htx_1", 1, now);
        const trn2 = makeTurn("ses_htx_main", "custom_turn_htx_2", 2, now);

        const attBytes = Buffer.from("HUB_CLI_ATT_PAYLOAD", "utf8");
        const attHash = sha256Hex(attBytes);
        const blobsByHash = new Map<string, Buffer>();
        const registerText = (text: string): string => {
          const buf = Buffer.from(text, "utf8");
          const h = sha256Hex(buf);
          blobsByHash.set(h, buf);
          return h;
        };
        blobsByHash.set(attHash, attBytes);

        const entries: TranscriptRecord[] = [];
        for (let seq = 1; seq <= 56; seq += 1) {
          if (seq === 1) {
            const text = "chunk-1";
            entries.push({
              entryId: "ent_htx_001",
              sessionId: "ses_htx_main",
              sequence: seq,
              turnId: "trn_htx_1",
              observedAt: now,
              source: "harness",
              harness: "codex",
              harnessVersion: "0.177.0",
              kind: "assistant_message",
              nativeItemId: "msg_eq_hub",
              role: "delta",
              contentBlobHash: registerText(text),
              byteLength: Buffer.byteLength(text, "utf8"),
              completeness: "unknown",
              contentText: text,
            });
            continue;
          }
          if (seq === 2) {
            const text = "chunk-1";
            entries.push({
              entryId: "ent_htx_002",
              sessionId: "ses_htx_main",
              sequence: seq,
              turnId: "trn_htx_1",
              observedAt: now,
              source: "harness",
              harness: "codex",
              harnessVersion: "0.177.0",
              kind: "assistant_message",
              nativeItemId: "msg_eq_hub",
              role: "final",
              contentBlobHash: registerText(text),
              replacesEquivalentEntryIds: ["ent_htx_001"],
              byteLength: Buffer.byteLength(text, "utf8"),
              completeness: "complete",
              contentText: text,
            });
            continue;
          }
          if (seq === 53) {
            entries.push({
              entryId: "ent_htx_053",
              sessionId: "ses_htx_main",
              sequence: seq,
              turnId: "custom_turn_htx_2",
              observedAt: now,
              source: "harness",
              kind: "attachment",
              toolCallId: "tc_hub_drill",
              role: "standalone",
              byteLength: attBytes.byteLength,
              completeness: "complete",
              attachment: {
                attachmentId: "att_htx_1",
                delivery: "inline_bytes",
                mediaType: "text/plain",
                originalName: "drill.txt",
                byteLength: attBytes.byteLength,
                sha256: attHash,
              },
            });
            continue;
          }
          if (seq === 54) {
            entries.push({
              entryId: "ent_htx_054",
              sessionId: "ses_htx_main",
              sequence: seq,
              turnId: "custom_turn_htx_2",
              observedAt: now,
              source: "harness",
              kind: "assistant_message",
              nativeItemId: "msg_int_hub",
              role: "delta",
              contentBlobHash: registerText("interrupted-delta-only"),
              byteLength: Buffer.byteLength("interrupted-delta-only", "utf8"),
              completeness: "partial_interrupted",
              contentText: "interrupted-delta-only",
            });
            continue;
          }
          if (seq === 55) {
            entries.push({
              entryId: "ent_htx_055",
              sessionId: "ses_htx_main",
              sequence: seq,
              turnId: "custom_turn_htx_2",
              observedAt: now,
              source: "star",
              kind: "gap",
              role: "gap",
              byteLength: 0,
              omittedBytes: 64,
              completeness: "missing_gap",
              summary: "Confirmed stream gap",
            });
            continue;
          }
          const turnId =
            seq === 12 || seq >= 53 ? "custom_turn_htx_2" : "trn_htx_1";
          const body = `hub-entry-${String(seq)}`;
          entries.push({
            entryId: `ent_htx_${String(seq).padStart(3, "0")}`,
            sessionId: "ses_htx_main",
            sequence: seq,
            turnId,
            observedAt: now,
            source: "harness",
            kind: "thought",
            role: "standalone",
            contentBlobHash: registerText(body),
            byteLength: Buffer.byteLength(body, "utf8"),
            completeness: "complete",
            contentText: body,
          });
        }

        const toolCall: ToolCall = {
          toolCallId: "tc_hub_drill",
          sessionId: "ses_htx_main",
          turnId: "custom_turn_htx_2",
          toolName: "cat_drill",
          status: "completed",
          startedAt: now,
          endedAt: now,
          durationMs: 2,
          inputEntryId: "ent_htx_053",
          completeness: "complete",
        };

        const batch: HubIngestBatchRequest = buildTestBatch({
          nodeId: "node-hub-tx",
          sentAt: now,
          blobs: [...blobsByHash.entries()].map(([blobHash, buf]) => ({
            blobHash,
            byteLength: buf.byteLength,
            encoding: "base64",
            contentBase64: buf.toString("base64"),
          })),
          attachments: [
            {
              attachmentId: "att_htx_1",
              sessionId: "ses_htx_main",
              turnId: "custom_turn_htx_2",
              delivery: "inline_bytes",
              mediaType: "text/plain",
              originalName: "drill.txt",
              byteLength: attBytes.byteLength,
              sha256: attHash,
              blobHash: attHash,
            },
          ],
          sessions: [
            { factHash: canonicalSha256(sesMain), session: sesMain },
            { factHash: canonicalSha256(sesEmpty), session: sesEmpty },
          ],
          turns: [
            { factHash: canonicalSha256(trn1), turn: trn1 },
            { factHash: canonicalSha256(trn2), turn: trn2 },
          ],
          transcriptEntries: entries.map((entry) => ({
            factHash: canonicalSha256(entry),
            entry,
          })),
          toolCalls: [{ factHash: canonicalSha256(toolCall), toolCall }],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
        });

        const ingestClient = hc<HubApi>(hub.baseUrl, {
          headers: { authorization: `Bearer ${TEST_INGEST_TOKEN}` },
        });
        const ingestRes = await ingestClient.api.v2.ingest.batch.$post({
          json: batch,
        });
        assert.equal(ingestRes.status, 200);

        const baseEnv = {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
        };
        const runHub = async (
          args: readonly string[],
          envOverrides?: Record<string, string>,
        ) => {
          const cap = createCaptureRuntime({
            args,
            cwd,
            env: { ...baseEnv, ...envOverrides },
          });
          const exitCode = await runCli(cap.runtime);
          return { exitCode, stdout: cap.stdout(), stderr: cap.stderr() };
        };

        // Empty session page.
        const emptyRes = await runHub(["transcript", "ses_htx_empty"]);
        assert.equal(emptyRes.exitCode, 0, emptyRes.stderr);
        assert.deepStrictEqual(
          transcriptPageResponseSchema.parse(JSON.parse(emptyRes.stdout).data),
          { sessionId: "ses_htx_empty", items: [] },
        );

        // Default limit 50 -> page 1 (50) + page 2 (6).
        const p1Res = await runHub(["transcript", "ses_htx_main"]);
        assert.equal(p1Res.exitCode, 0, p1Res.stderr);
        const p1Raw = JSON.parse(p1Res.stdout).data as Record<string, unknown>;
        for (const forbidden of [
          "turns",
          "toolCalls",
          "milestones",
          "usageLedger",
        ]) {
          assert.equal(forbidden in p1Raw, false);
        }
        const p1 = transcriptPageResponseSchema.parse(p1Raw);
        assert.equal(p1.items.length, 50);
        assert.ok(p1.nextCursor !== undefined);

        const p1TextRes = await runHub([
          "transcript",
          "ses_htx_main",
          "--output",
          "text",
        ]);
        assert.equal(p1TextRes.exitCode, 0);
        assert.ok(p1TextRes.stdout.includes("replaces=ent_htx_001"));
        assert.ok(p1TextRes.stdout.includes(`NextCursor: ${p1.nextCursor}`));

        const p2Res = await runHub([
          "transcript",
          "ses_htx_main",
          "--cursor",
          p1.nextCursor,
        ]);
        assert.equal(p2Res.exitCode, 0, p2Res.stderr);
        const p2 = transcriptPageResponseSchema.parse(
          JSON.parse(p2Res.stdout).data,
        );
        assert.equal(p2.items.length, 6);
        assert.equal(p2.nextCursor, undefined);

        const allItems = [...p1.items, ...p2.items];
        assert.deepStrictEqual(
          allItems.map((i) => i.sequence),
          Array.from({ length: 56 }, (_, idx) => idx + 1),
        );

        // Prefix-hint dual lookup works for turnId without `trn_` prefix (`custom_turn_htx_2`)
        // and preserves sequence jump [12, 53, 54, 55, 56] without inventing gap entries.
        const customTurnP1 = await runHub([
          "transcript",
          "custom_turn_htx_2",
          "--limit",
          "3",
        ]);
        assert.equal(customTurnP1.exitCode, 0, customTurnP1.stderr);
        const ct1 = transcriptPageResponseSchema.parse(
          JSON.parse(customTurnP1.stdout).data,
        );
        assert.equal(ct1.turnId, "custom_turn_htx_2");
        assert.deepStrictEqual(
          ct1.items.map((i) => i.sequence),
          [12, 53, 54],
        );
        assert.ok(ct1.nextCursor !== undefined);

        const customTurnP2 = await runHub([
          "transcript",
          "custom_turn_htx_2",
          "--limit",
          "3",
          "--cursor",
          ct1.nextCursor,
        ]);
        assert.equal(customTurnP2.exitCode, 0, customTurnP2.stderr);
        const ct2 = transcriptPageResponseSchema.parse(
          JSON.parse(customTurnP2.stdout).data,
        );
        assert.deepStrictEqual(
          ct2.items.map((i) => i.sequence),
          [55, 56],
        );
        assert.equal(ct2.nextCursor, undefined);

        // Text output on page 2 shows attachment, summary, and toolCall.
        const customTurnP2Text = await runHub([
          "transcript",
          "custom_turn_htx_2",
          "--limit",
          "2",
          "--output",
          "text",
        ]);
        assert.equal(customTurnP2Text.exitCode, 0);
        assert.ok(customTurnP2Text.stdout.includes("attachment=att_htx_1"));
        assert.ok(customTurnP2Text.stdout.includes("toolCall=tc_hub_drill"));

        // Cross-page drill-down: entry, attachment, and tool.
        const entryRes = await runHub(["entry", "ent_htx_054"]);
        assert.equal(entryRes.exitCode, 0, entryRes.stderr);
        assert.equal(
          transcriptRecordSchema.parse(JSON.parse(entryRes.stdout).data)
            .contentText,
          "interrupted-delta-only",
        );

        const attOutPath = path.join(cwd, "downloaded-drill.txt");
        const attRes = await runHub([
          "attachment",
          "att_htx_1",
          "--out",
          attOutPath,
        ]);
        assert.equal(attRes.exitCode, 0, attRes.stderr);
        assert.deepStrictEqual(readFileSync(attOutPath), attBytes);

        const toolRes = await runHub([
          "tool",
          "custom_turn_htx_2",
          "tc_hub_drill",
        ]);
        assert.equal(toolRes.exitCode, 0, toolRes.stderr);
        const toolDetail = toolCallDetailResponseSchema.parse(
          JSON.parse(toolRes.stdout).data,
        );
        assert.equal(toolDetail.input.attachment?.attachmentId, "att_htx_1");

        // Export parity check.
        const exportDir = path.join(cwd, "hub-export");
        const exportRes = await runHub([
          "export",
          "--session",
          "ses_htx_main",
          "--out",
          exportDir,
        ]);
        assert.equal(exportRes.exitCode, 0, exportRes.stderr);
        const exported = readFileSync(
          path.join(exportDir, "archive.jsonl"),
          "utf8",
        )
          .trim()
          .split("\n")
          .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)))
          .filter((r) => r.recordType === "transcript_entry")
          .toSorted((a, b) => a.sequence - b.sequence);
        assert.deepStrictEqual(
          exported.map((r) => ({
            entryId: r.entryId,
            sequence: r.sequence,
            replacesEquivalentEntryIds: r.replacesEquivalentEntryIds,
          })),
          allItems.map((i) => ({
            entryId: i.entryId,
            sequence: i.sequence,
            replacesEquivalentEntryIds: i.replacesEquivalentEntryIds,
          })),
        );

        // Error cases: 404, bad/cross-scope cursors, limit bounds, auth, managed guard, schema modes.
        const missingSes = await runHub([
          "transcript",
          "ses_missing_404",
          "--cursor",
          "bad!",
        ]);
        assert.equal(missingSes.exitCode, 1);
        assert.equal(JSON.parse(missingSes.stderr).variant, "notFound");

        const missingTrn = await runHub(["transcript", "trn_missing_404"]);
        assert.equal(missingTrn.exitCode, 1);
        assert.equal(JSON.parse(missingTrn.stderr).variant, "notFound");

        for (const badArgs of [
          ["transcript", "ses_htx_main", "--cursor", `${p1.nextCursor}=`],
          ["transcript", "ses_htx_empty", "--cursor", p1.nextCursor],
          ["transcript", "custom_turn_htx_2", "--cursor", p1.nextCursor],
          ["transcript", "ses_htx_main", "--cursor", ct1.nextCursor],
          ["transcript", "ses_htx_main", "--limit", "1001"],
        ]) {
          const badRes = await runHub(badArgs);
          assert.equal(
            badRes.exitCode,
            1,
            `Expected exit 1 for ${badArgs.join(" ")}`,
          );
          assert.equal(JSON.parse(badRes.stderr).variant, "requestFailed");
        }

        for (const usageBad of [
          ["transcript", "ses_htx_main", "--limit", "0"],
          ["transcript", "ses_htx_main", "--limit", "abc"],
        ]) {
          const badUsage = await runHub(usageBad);
          assert.equal(badUsage.exitCode, 2);
        }

        const forbiddenRes = await runHub(["transcript", "ses_htx_main"], {
          STAR_HUB_READ_TOKEN: TEST_INGEST_TOKEN,
        });
        assert.equal(forbiddenRes.exitCode, 1);

        const managedRes = await runHub(["transcript", "ses_htx_main"], {
          STAR_MANAGED: "1",
        });
        assert.equal(managedRes.exitCode, 1);
        assert.equal(JSON.parse(managedRes.stderr).variant, "managedForbidden");

        const schemaRes = await runHub(["transcript", "--schema"]);
        assert.equal(schemaRes.exitCode, 0);
        const schemaDoc = JSON.parse(schemaRes.stdout) as {
          readonly schemaVersion: string;
          readonly outputs: { readonly modes: Record<string, unknown> };
        };
        assert.equal(schemaDoc.schemaVersion, "7");
        assert.deepStrictEqual(
          Object.keys(schemaDoc.outputs.modes).toSorted(),
          ["structured", "text"],
        );
      } finally {
        await hub.stop();
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
});
