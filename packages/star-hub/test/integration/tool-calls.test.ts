import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  canonicalSha256,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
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

const TEST_IDENTITY = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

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
    nodeId: "node-hub-tools",
    lifecycle: "open",
    summaryStatus: "idle",
    executionTarget: { harness: "mcode", model: "acme/model" },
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
    requestedTarget: { harness: "mcode", model: "acme/model" },
    effortSelection: "harness_default",
    replyDeliveryStatus: "no_reply_body",
    hasTranscriptGap: false,
    startedAt,
    endedAt: startedAt,
  };
}

void describe("star-hub tools and tool commands", () => {
  void it(
    "lists paginated tool calls (>50, cross-page/cross-turn children) and inspects single tool calls with strict ownership and evidence states",
    { timeout: 30_000 },
    async () => {
      const hub = await startBuiltHubServer();
      const cwd = mkdtempSync(path.join(tmpdir(), "star-hub-tools-cli-"));
      try {
        const baseMs = Date.parse("2026-12-16T03:00:00.000Z");
        const now = new Date(baseMs).toISOString();
        const sharedId = "mcp/ns:tool/../shared:7";

        const sesA = makeSession("ses_hub_a", now);
        const sesB = makeSession("ses_hub_b", now);
        const trnA1 = makeTurn("ses_hub_a", "trn_hub_a1", 1, now);
        const trnA2 = makeTurn(
          "ses_hub_a",
          "trn_hub_a2",
          2,
          new Date(baseMs + 60_000).toISOString(),
        );
        const trnB1 = makeTurn("ses_hub_b", "trn_hub_b1", 1, now);

        const toolCalls: ToolCall[] = [
          {
            toolCallId: sharedId,
            sessionId: "ses_hub_a",
            turnId: "trn_hub_a1",
            toolName: "run_cmd",
            status: "completed",
            startedAt: new Date(baseMs + 1000).toISOString(),
            endedAt: new Date(baseMs + 1050).toISOString(),
            durationMs: 50,
            inputEntryId: "ent_ha_in",
            outputEntryId: "ent_ha_out",
            completeness: "empty",
          },
          {
            toolCallId: sharedId,
            sessionId: "ses_hub_b",
            turnId: "trn_hub_b1",
            toolName: "run_cmd_b",
            status: "completed",
            startedAt: new Date(baseMs + 1000).toISOString(),
            endedAt: new Date(baseMs + 1050).toISOString(),
            durationMs: 50,
            inputEntryId: "ent_hb_in",
            outputEntryId: "ent_hb_out",
            completeness: "truncated_by_harness",
          },
          // Hub has toolCall row pointing to a not-yet-synced output entry.
          {
            toolCallId: "tc_hub_missing_entry",
            sessionId: "ses_hub_a",
            turnId: "trn_hub_a2",
            toolName: "sync_pending_tool",
            status: "interrupted",
            startedAt: new Date(baseMs + 70_000).toISOString(),
            inputEntryId: "ent_ha_partial",
            outputEntryId: "ent_not_in_hub_yet",
            completeness: "partial_interrupted",
          },
          // Cross-turn child of sharedId!
          {
            toolCallId: "tc_hub_turn2_child",
            sessionId: "ses_hub_a",
            turnId: "trn_hub_a2",
            parentToolCallId: sharedId,
            toolName: "child_turn2",
            status: "completed",
            startedAt: new Date(baseMs + 71_000).toISOString(),
            endedAt: new Date(baseMs + 71_010).toISOString(),
            durationMs: 10,
            completeness: "complete",
          },
        ];

        // Add 51 more tool calls to trn_hub_a1 (making 52 in turn 1, 54 total in ses_hub_a).
        for (let i = 1; i <= 51; i += 1) {
          const startedAt = new Date(baseMs + (i + 1) * 1000).toISOString();
          toolCalls.push({
            toolCallId: `tc_hub_bulk_${String(i).padStart(3, "0")}`,
            sessionId: "ses_hub_a",
            turnId: "trn_hub_a1",
            ...(i === 51 ? { parentToolCallId: sharedId } : {}),
            toolName: `bulk_${String(i)}`,
            status: "completed",
            startedAt,
            endedAt: startedAt,
            durationMs: 5,
            completeness: "complete",
          });
        }

        const entries: TranscriptRecord[] = [
          {
            entryId: "ent_ha_in",
            sessionId: "ses_hub_a",
            sequence: 1,
            turnId: "trn_hub_a1",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: sharedId,
            role: "standalone",
            byteLength: 14,
            completeness: "complete",
            contentText: '{"side":"hubA"}',
          },
          {
            entryId: "ent_ha_out",
            sessionId: "ses_hub_a",
            sequence: 2,
            turnId: "trn_hub_a1",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: sharedId,
            role: "final",
            byteLength: 0,
            completeness: "empty",
            contentText: "",
          },
          {
            entryId: "ent_ha_partial",
            sessionId: "ses_hub_a",
            sequence: 3,
            turnId: "trn_hub_a2",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: "tc_hub_missing_entry",
            role: "delta",
            byteLength: 7,
            completeness: "partial_interrupted",
            contentText: "partial",
          },
          {
            entryId: "ent_hb_in",
            sessionId: "ses_hub_b",
            sequence: 1,
            turnId: "trn_hub_b1",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: sharedId,
            role: "standalone",
            byteLength: 14,
            completeness: "complete",
            contentText: '{"side":"hubB"}',
          },
          {
            entryId: "ent_hb_out",
            sessionId: "ses_hub_b",
            sequence: 2,
            turnId: "trn_hub_b1",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: sharedId,
            role: "final",
            byteLength: 9,
            omittedBytes: 1024,
            completeness: "truncated_by_harness",
            contentText: "hubB-out!",
          },
        ];

        const batch: HubIngestBatchRequest = buildTestBatch({
          nodeId: "node-hub-tools",
          sentAt: now,
          blobs: [],
          attachments: [],
          sessions: [
            { factHash: canonicalSha256(sesA), session: sesA },
            { factHash: canonicalSha256(sesB), session: sesB },
          ],
          turns: [
            { factHash: canonicalSha256(trnA1), turn: trnA1 },
            { factHash: canonicalSha256(trnA2), turn: trnA2 },
            { factHash: canonicalSha256(trnB1), turn: trnB1 },
          ],
          transcriptEntries: entries.map((entry) => ({
            factHash: canonicalSha256(entry),
            entry,
          })),
          toolCalls: toolCalls.map((toolCall) => ({
            factHash: canonicalSha256(toolCall),
            toolCall,
          })),
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
        });

        const rpc = hc<HubApi>(hub.baseUrl);
        const ingestRes = await rpc.api.v2.ingest.batch.$post(
          { json: batch },
          { headers: { authorization: `Bearer ${TEST_INGEST_TOKEN}` } },
        );
        assert.equal(ingestRes.status, 200);

        const env = {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
        };

        // 1. --schema v7 check (structured & text only, no json mode, no shell in examples).
        const schemaCap = createCaptureRuntime({
          args: ["tools", "--schema"],
          cwd,
          env,
        });
        assert.equal(await runCli(schemaCap.runtime), 0);
        const schemaDoc = JSON.parse(schemaCap.stdout()) as {
          schemaVersion: string;
          outputs: { default: string; modes: Record<string, unknown> };
          examples: Record<string, unknown>[];
        };
        assert.equal(schemaDoc.schemaVersion, "7");
        assert.equal(schemaDoc.outputs.default, "structured");
        assert.deepStrictEqual(
          Object.keys(schemaDoc.outputs.modes).toSorted(),
          ["structured", "text"],
        );
        assert.equal(
          schemaDoc.examples.every((ex) => !("shell" in ex)),
          true,
        );

        // 2. Default limit 50 pagination across pages + cross-page/cross-turn childToolCallIds.
        const page1Cap = createCaptureRuntime({
          args: ["tools", "ses_hub_a"],
          cwd,
          env,
        });
        assert.equal(await runCli(page1Cap.runtime), 0);
        const page1Env = JSON.parse(page1Cap.stdout()) as {
          schemaVersion: string;
          data: unknown;
        };
        assert.equal(page1Env.schemaVersion, "3");
        const page1 = toolsPageResponseSchema.parse(page1Env.data);
        assert.equal(page1.items.length, 50);
        assert.ok(page1.nextCursor !== undefined);
        assert.deepStrictEqual(page1.items[0]?.childToolCallIds, [
          "tc_hub_bulk_051",
          "tc_hub_turn2_child",
        ]);

        const page2Cap = createCaptureRuntime({
          args: ["tools", "ses_hub_a", "--cursor", page1.nextCursor],
          cwd,
          env,
        });
        assert.equal(await runCli(page2Cap.runtime), 0);
        const page2 = toolsPageResponseSchema.parse(
          (JSON.parse(page2Cap.stdout()) as { data: unknown }).data,
        );
        assert.equal(page2.items.length, 4);
        assert.equal(page2.nextCursor, undefined);

        // Text mode shows NextCursor and parent/child links.
        const textToolsCap = createCaptureRuntime({
          args: ["tools", "trn_hub_a1", "--limit", "2", "--output", "text"],
          cwd,
          env,
        });
        assert.equal(await runCli(textToolsCap.runtime), 0);
        assert.match(textToolsCap.stdout(), /NextCursor:\s+\S+/u);
        assert.match(
          textToolsCap.stdout(),
          /children=tc_hub_bulk_051,tc_hub_turn2_child/u,
        );

        // 3. Single tool detail across two sessions with identical slash/colon ID.
        const detACap = createCaptureRuntime({
          args: ["tool", "ses_hub_a", sharedId],
          cwd,
          env,
        });
        assert.equal(await runCli(detACap.runtime), 0);
        const detA = toolCallDetailResponseSchema.parse(
          (JSON.parse(detACap.stdout()) as { data: unknown }).data,
        );
        assert.equal(detA.sessionId, "ses_hub_a");
        assert.equal(detA.input.contentText, '{"side":"hubA"}');
        assert.equal(detA.output.state, "empty");
        assert.equal(detA.output.contentText, "");

        // Follow-up `star-hub entry` on returned transcriptEntryId works.
        const entryCap = createCaptureRuntime({
          args: ["entry", detA.input.entryId!],
          cwd,
          env,
        });
        assert.equal(await runCli(entryCap.runtime), 0);
        assert.match(entryCap.stdout(), /hubA/u);

        const detBCap = createCaptureRuntime({
          args: ["tool", "trn_hub_b1", sharedId],
          cwd,
          env,
        });
        assert.equal(await runCli(detBCap.runtime), 0);
        const detB = toolCallDetailResponseSchema.parse(
          (JSON.parse(detBCap.stdout()) as { data: unknown }).data,
        );
        assert.equal(detB.sessionId, "ses_hub_b");
        assert.equal(detB.output.state, "truncated");
        assert.equal(detB.output.omittedBytes, 1024);

        // 4. Same session other turn -> 409 conflict TOOL_CALL_TURN_MISMATCH (no session fallback!).
        const mismatchCap = createCaptureRuntime({
          args: ["tool", "trn_hub_a2", sharedId],
          cwd,
          env,
        });
        assert.equal(await runCli(mismatchCap.runtime), 1);
        const mismatchEnv = JSON.parse(mismatchCap.stderr()) as {
          variant: string;
          data: { code: string; statusCode?: number };
        };
        assert.equal(mismatchEnv.variant, "conflict");
        assert.equal(mismatchEnv.data.code, "TOOL_CALL_TURN_MISMATCH");
        assert.equal(mismatchEnv.data.statusCode, 409);

        // 5. Missing tool call on valid turn -> notFound (no session fallback!).
        const missingToolCap = createCaptureRuntime({
          args: ["tool", "trn_hub_b1", "tc_hub_turn2_child"],
          cwd,
          env,
        });
        assert.equal(await runCli(missingToolCap.runtime), 1);
        const missingToolEnv = JSON.parse(missingToolCap.stderr()) as {
          variant: string;
          data: { id: string; code: string; message: string };
        };
        assert.equal(missingToolEnv.variant, "notFound");
        assert.equal(missingToolEnv.data.id, "tc_hub_turn2_child");

        // 6. Hub temporarily missing linked entry -> entry_not_found, neutral text without claiming transport delay.
        const missingEntryCap = createCaptureRuntime({
          args: [
            "tool",
            "trn_hub_a2",
            "tc_hub_missing_entry",
            "--output",
            "text",
          ],
          cwd,
          env,
        });
        assert.equal(await runCli(missingEntryCap.runtime), 0);
        assert.match(
          missingEntryCap.stdout(),
          /Output: state=entry_not_found entryId=ent_not_in_hub_yet/u,
        );
        assert.doesNotMatch(
          missingEntryCap.stdout(),
          /sync delay|transport delay|in transit/iu,
        );

        // 7. Invalid --limit 0 (exit 2) vs --limit 1001 (exit 1).
        const zeroLimitCap = createCaptureRuntime({
          args: ["tools", "ses_hub_a", "--limit", "0"],
          cwd,
          env,
        });
        assert.equal(await runCli(zeroLimitCap.runtime), 2);

        const overLimitCap = createCaptureRuntime({
          args: ["tools", "ses_hub_a", "--limit", "1001"],
          cwd,
          env,
        });
        assert.equal(await runCli(overLimitCap.runtime), 1);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        await hub.stop();
      }
    },
  );
});
